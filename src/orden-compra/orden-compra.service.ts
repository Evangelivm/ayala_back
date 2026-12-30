import { Injectable, BadRequestException, Optional } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import type PDFKit from 'pdfkit';
import * as path from 'path';
import * as dayjs from 'dayjs';
import * as utc from 'dayjs/plugin/utc';
import * as timezone from 'dayjs/plugin/timezone';
import { OrdenCompraData, DetalleItem } from './orden-compra.interfaces';
import { PrismaThirdService } from '../prisma/prisma-third.service';
import { PrismaService } from '../prisma/prisma.service';
import { randomUUID } from 'crypto';
import {
  CreateOrdenCompraDto,
  CreateBatchOrdenCompraDto,
  AgruparOrdenesDto,
  AgregarOrdenNuevaDto,
} from './dto/create-orden-compra.dto';
import { WebsocketGateway } from '../websocket/websocket.gateway';
import { SearchService } from '../search/search.service';
import { NumeracionOrdenService } from '../numeracion-orden/numeracion-orden.service';
import {
  asegurarCodigoGrupo,
  obtenerCodigosGrupos,
} from '../numeracion-orden/grupo-multifactura';

// Configurar plugins de dayjs
dayjs.extend(utc);
dayjs.extend(timezone);

@Injectable()
export class OrdenCompraService {
  constructor(
    private readonly prismaThird: PrismaThirdService,
    private readonly prisma: PrismaService,
    private readonly websocketGateway: WebsocketGateway,
    private readonly numeracion: NumeracionOrdenService,
    @Optional() private readonly searchService?: SearchService,
  ) {}

  /**
   * Obtiene la fecha actual en formato YYYY-MM-DD en zona horaria de Lima
   */
  private obtenerFechaActual(): string {
    return dayjs().tz('America/Lima').format('YYYY-MM-DD');
  }

  /**
   * Obtiene el tipo de cambio oficial de SUNAT
   * Primero busca en la base de datos, si no existe o es de otro día, consulta a SUNAT
   * @returns Promise con el tipo de cambio (venta)
   */
  async obtenerTipoCambioSunat(): Promise<number> {
    const fechaActual = this.obtenerFechaActual();

    try {
      // Buscar en la base de datos el tipo de cambio del día actual
      const tipoCambioDB = await this.prismaThird.tipo_cambio.findFirst({
        where: {
          fecha: new Date(fechaActual),
        },
        orderBy: {
          id: 'desc',
        },
      });

      // Si existe y es del día actual, retornarlo
      if (tipoCambioDB && tipoCambioDB.tipo_cambio) {
        console.log(
          'Usando tipo de cambio desde BD:',
          tipoCambioDB.tipo_cambio,
        );
        return parseFloat(tipoCambioDB.tipo_cambio.toString());
      }

      // Si no existe, consultar a SUNAT
      console.log('Consultando tipo de cambio a SUNAT...');
      const response = await fetch(
        'https://www.sunat.gob.pe/a/txt/tipoCambio.txt',
      );
      const texto = await response.text();

      // El formato es: compra|venta
      const [compra, venta] = texto.trim().split('|').map(parseFloat);

      // Guardar en la base de datos
      await this.prismaThird.tipo_cambio.create({
        data: {
          fecha: new Date(fechaActual),
          tipo_cambio: venta,
        },
      });

      console.log('Tipo de cambio obtenido y guardado en BD:', venta);

      return venta;
    } catch (error) {
      console.error('Error al obtener tipo de cambio:', error);

      // En caso de error, intentar obtener el último tipo de cambio registrado
      try {
        const ultimoTipoCambio = await this.prismaThird.tipo_cambio.findFirst({
          orderBy: {
            fecha: 'desc',
          },
        });

        if (ultimoTipoCambio && ultimoTipoCambio.tipo_cambio) {
          console.log(
            'Usando último tipo de cambio registrado:',
            ultimoTipoCambio.tipo_cambio,
          );
          return parseFloat(ultimoTipoCambio.tipo_cambio.toString());
        }
      } catch (dbError) {
        console.error('Error al buscar tipo de cambio en BD:', dbError);
      }

      // Si todo falla, retornar 0
      return 0;
    }
  }

  /**
   * Obtiene todas las órdenes de compra
   * @returns Promise con array de órdenes de compra
   */
  async findAll() {
    try {
      const ordenes = await this.prismaThird.ordenes_compra.findMany({
        where: { deleted_at: null },
        orderBy: {
          fecha_registro: 'desc',
        },
        // Límite temporal mientras se migra este listado a la búsqueda
        // por Elasticsearch (con paginación real). Sin esto, la query
        // traía la tabla completa con detalles anidados en cada carga.
        take: 300,
        include: {
          proveedores: { select: { nombre_proveedor: true, ruc: true } },
          detalles_orden_compra: true,
          multifactura_detalle: {
            select: { nro_serie: true, nro_factura: true },
          },
          usuarios: { select: { nombre: true } },
        },
      });

      const camionIds = [
        ...new Set([
          ...ordenes.map((o) => o.id_camion).filter(Boolean),
          ...ordenes
            .flatMap((o) => o.detalles_orden_compra.map((d) => d.id_camion))
            .filter(Boolean),
        ]),
      ] as number[];
      const camionesMap = new Map<number, any>();
      if (camionIds.length > 0) {
        const camiones = await this.prisma.camiones.findMany({
          where: { id_camion: { in: camionIds } },
          select: {
            id_camion: true,
            placa: true,
            tipo: true,
            nombre_chofer: true,
            apellido_chofer: true,
          },
        });
        camiones.forEach((c) => camionesMap.set(c.id_camion, c));
      }

      const codigosGrupo = await obtenerCodigosGrupos(
        this.prismaThird,
        ordenes.map((o) => o.grupo_id),
      );

      return ordenes.map((orden) => {
        const camion = orden.id_camion
          ? camionesMap.get(orden.id_camion)
          : null;
        return {
          ...orden,
          grupo_codigo: orden.grupo_id
            ? (codigosGrupo.get(orden.grupo_id) ?? null)
            : null,
          fecha_orden: orden.fecha_orden
            ? dayjs.utc(orden.fecha_orden).format('YYYY-MM-DD')
            : null,
          fecha_registro: orden.fecha_registro
            ? dayjs.utc(orden.fecha_registro).format('YYYY-MM-DD')
            : null,
          nombre_proveedor: orden.proveedores?.nombre_proveedor || null,
          ruc_proveedor: orden.proveedores?.ruc || null,
          nombre_registrador: (orden as any).usuarios?.nombre || null,
          items: (orden.detalles_orden_compra || []).map((detalle) => ({
            ...detalle,
            placa_vehiculo: detalle.id_camion
              ? camionesMap.get(detalle.id_camion)?.placa || null
              : null,
          })),
          unidad_id: orden.id_camion || null,
          placa_unidad: camion?.placa || null,
          tipo_unidad: camion?.tipo || null,
          nombre_chofer: camion?.nombre_chofer || null,
          apellido_chofer: camion?.apellido_chofer || null,
          multifacturas_nros:
            ((orden as any).multifactura_detalle || [])
              .map((m: any) =>
                [m.nro_serie, m.nro_factura].filter(Boolean).join(' - '),
              )
              .filter(Boolean)
              .join(', ') || null,
        };
      });
    } catch (error) {
      console.error('Error obteniendo órdenes de compra:', error);
      throw error;
    }
  }

  /**
   * Obtiene el siguiente número de orden disponible
   * @returns Promise con el siguiente número de orden en formato SERIE-NUMERO (ej: 0001-00009)
   */
  async obtenerSiguienteNumeroOrden(): Promise<{
    serie: string;
    nroDoc: string;
    numero_orden_completo: string;
  }> {
    try {
      // Obtener la última orden de compra registrada
      const ultimaOrden = await this.prismaThird.ordenes_compra.findFirst({
        orderBy: {
          id_orden_compra: 'desc',
        },
        select: {
          numero_orden: true,
        },
      });

      let serie = '0001';
      let siguienteNumero = 1;

      if (ultimaOrden && ultimaOrden.numero_orden) {
        // Separar serie y número del formato "0001-00008"
        const partes = ultimaOrden.numero_orden.split('-');
        if (partes.length === 2) {
          serie = partes[0];
          const ultimoNumero = parseInt(partes[1], 10);
          if (!isNaN(ultimoNumero)) {
            siguienteNumero = ultimoNumero + 1;
          }
        }
      }

      // Formatear el número con ceros a la izquierda (5 dígitos)
      const nroDoc = siguienteNumero.toString().padStart(5, '0');
      const numero_orden_completo = `${serie}-${nroDoc}`;

      return {
        serie,
        nroDoc,
        numero_orden_completo,
      };
    } catch (error) {
      console.error('Error obteniendo siguiente número de orden:', error);
      // En caso de error, retornar valores por defecto
      return {
        serie: '0001',
        nroDoc: '00001',
        numero_orden_completo: '0001-00001',
      };
    }
  }

  /**
   * Crea una nueva orden de compra con sus detalles
   * @param createOrdenCompraDto - Datos de la orden de compra a crear
   * @param usuarioId - ID del usuario que registra la orden
   * @returns Promise con la orden de compra creada
   */
  async create(createOrdenCompraDto: CreateOrdenCompraDto, usuarioId: number) {
    try {
      // Validar que el proveedor existe
      const proveedor = await this.prismaThird.proveedores.findUnique({
        where: { id_proveedor: createOrdenCompraDto.id_proveedor },
      });

      if (!proveedor) {
        throw new BadRequestException(
          `Proveedor con ID ${createOrdenCompraDto.id_proveedor} no encontrado`,
        );
      }

      // Validar que los items existen
      for (const item of createOrdenCompraDto.items) {
        const itemDB = await this.prismaThird.listado_items_2025.findUnique({
          where: { codigo: item.codigo_item },
        });

        if (!itemDB) {
          throw new BadRequestException(
            `Item con código ${item.codigo_item} no encontrado`,
          );
        }
      }

      // Obtener el tipo de cambio antes de crear la orden
      const tipoCambio = await this.obtenerTipoCambioSunat();

      // Crear la orden de compra con sus detalles en una transacción.
      // Si el número solicitado ya no es válido (lo usó otra orden o lo tiene
      // reservado otra persona) se reasigna el siguiente libre en vez de fallar.
      let forzarNuevoNumero = false;
      let numeroReasignado = false;
      let ordenCompra: Awaited<
        ReturnType<OrdenCompraService['crearOrdenCompraTx']>
      >;
      for (let intento = 1; ; intento++) {
        try {
          const resultado = await this.prismaThird.$transaction(async (tx) => {
            const asignado = await this.numeracion.prepararNumeroParaGuardar(
              tx,
              'compra',
              createOrdenCompraDto.reserva_owner,
              createOrdenCompraDto.numero_orden,
              forzarNuevoNumero,
            );
            const creada = await this.crearOrdenCompraTx(
              tx,
              createOrdenCompraDto,
              usuarioId,
              tipoCambio,
              asignado.numero_orden,
            );
            await this.numeracion.consumirReservas(tx, 'compra', [
              createOrdenCompraDto.numero_orden,
              asignado.numero_orden,
            ]);
            return { creada, reasignado: asignado.reasignado };
          });
          ordenCompra = resultado.creada;
          numeroReasignado = resultado.reasignado;
          break;
        } catch (error) {
          // Choque de número con otro guardado simultáneo: reintentar con uno nuevo
          if (this.numeracion.esViolacionUnica(error) && intento < 3) {
            forzarNuevoNumero = true;
            continue;
          }
          throw error;
        }
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();

      // Indexar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne(
          'ordenes_compra',
          ordenCompra.id_orden_compra,
        );
      }

      return {
        success: true,
        message: 'Orden de compra creada exitosamente',
        data: ordenCompra,
        numero_orden: ordenCompra.numero_orden,
        numero_reasignado: numeroReasignado,
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al crear orden de compra:', error);
      throw new BadRequestException(
        `Error al crear orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Crea varias órdenes de compra a la vez (multifactura). Todas comparten
   * un grupo_id y se guardan en una sola transacción: si una falla, ninguna
   * se crea. Los números se resuelven igual que en create() (reasignación
   * automática si alguno ya no es válido).
   */
  async createBatch(batchDto: CreateBatchOrdenCompraDto, usuarioId: number) {
    try {
      const { ordenes, reserva_owner } = batchDto;

      for (const orden of ordenes) {
        const proveedor = await this.prismaThird.proveedores.findUnique({
          where: { id_proveedor: orden.id_proveedor },
        });
        if (!proveedor) {
          throw new BadRequestException(
            `Proveedor con ID ${orden.id_proveedor} no encontrado`,
          );
        }
        for (const item of orden.items) {
          const itemDB = await this.prismaThird.listado_items_2025.findUnique({
            where: { codigo: item.codigo_item },
          });
          if (!itemDB) {
            throw new BadRequestException(
              `Item con código ${item.codigo_item} no encontrado`,
            );
          }
        }
      }

      const tipoCambio = await this.obtenerTipoCambioSunat();
      const grupoId = randomUUID();

      let forzarNuevoNumero = false;
      let creadas: {
        orden: Awaited<ReturnType<OrdenCompraService['crearOrdenCompraTx']>>;
        solicitado: string;
        reasignado: boolean;
      }[] = [];

      for (let intento = 1; ; intento++) {
        try {
          creadas = await this.prismaThird.$transaction(
            async (tx) => {
              const resultado: typeof creadas = [];
              await asegurarCodigoGrupo(tx, grupoId);
              // En secuencia: cada orden creada ocupa su número para la siguiente
              for (const dtoOrden of ordenes) {
                const asignado =
                  await this.numeracion.prepararNumeroParaGuardar(
                    tx,
                    'compra',
                    reserva_owner,
                    dtoOrden.numero_orden,
                    forzarNuevoNumero,
                  );
                const orden = await this.crearOrdenCompraTx(
                  tx,
                  dtoOrden,
                  usuarioId,
                  tipoCambio,
                  asignado.numero_orden,
                  grupoId,
                );
                await this.numeracion.consumirReservas(tx, 'compra', [
                  dtoOrden.numero_orden,
                  asignado.numero_orden,
                ]);
                resultado.push({
                  orden,
                  solicitado: dtoOrden.numero_orden,
                  reasignado: asignado.reasignado,
                });
              }
              return resultado;
            },
            { timeout: 30000 },
          );
          break;
        } catch (error) {
          if (this.numeracion.esViolacionUnica(error) && intento < 3) {
            forzarNuevoNumero = true;
            continue;
          }
          throw error;
        }
      }

      this.websocketGateway.emitOrdenCompraUpdate();

      if (this.searchService) {
        for (const { orden } of creadas) {
          this.searchService.reindexOne(
            'ordenes_compra',
            orden.id_orden_compra,
          );
        }
      }

      return {
        success: true,
        message: `${creadas.length} órdenes de compra creadas exitosamente`,
        grupo_id: grupoId,
        ordenes: creadas.map(({ orden, solicitado, reasignado }) => ({
          id_orden_compra: orden.id_orden_compra,
          numero_orden: orden.numero_orden,
          numero_solicitado: solicitado,
          numero_reasignado: reasignado,
          total: orden.total,
        })),
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      console.error('Error al crear multifactura de compra:', error);
      throw new BadRequestException(
        `Error al crear las órdenes de compra: ${error.message}`,
      );
    }
  }

  /**
   * Copia la cotización de una orden a las demás órdenes de su grupo
   * (la cotización de una multifactura es una sola para todas).
   */
  async propagarCotizacionAGrupo(id: number): Promise<{ actualizadas: number }> {
    const origen = await this.prismaThird.ordenes_compra.findUnique({
      where: { id_orden_compra: id },
      select: { grupo_id: true, url_cotizacion: true },
    });
    if (!origen) {
      throw new BadRequestException(`Orden de compra con ID ${id} no encontrada`);
    }
    if (!origen.grupo_id || !origen.url_cotizacion) return { actualizadas: 0 };

    const hermanas = await this.prismaThird.ordenes_compra.findMany({
      where: {
        grupo_id: origen.grupo_id,
        id_orden_compra: { not: id },
        deleted_at: null,
      },
      select: { id_orden_compra: true },
    });
    for (const h of hermanas) {
      await this.updateCotizacionUrl(h.id_orden_compra, origen.url_cotizacion);
    }
    return { actualizadas: hermanas.length };
  }

  /**
   * Un grupo con una sola orden vigente (o ninguna) deja de ser grupo:
   * se limpia el grupo_id de la que quede.
   */
  private async normalizarGrupo(grupoId: string | null | undefined) {
    if (!grupoId) return;
    const miembros = await this.prismaThird.ordenes_compra.findMany({
      where: { grupo_id: grupoId, deleted_at: null },
      select: { id_orden_compra: true },
    });
    if (miembros.length !== 1) return;
    const id = miembros[0].id_orden_compra;
    await this.prismaThird.ordenes_compra.update({
      where: { id_orden_compra: id },
      data: { grupo_id: null },
    });
    this.searchService?.reindexOne('ordenes_compra', id);
  }

  /**
   * Convierte órdenes existentes en multifactura: crea un grupo nuevo con ellas
   * (2 o más) o las suma a un grupo existente. No cambia números ni datos.
   * Cotización: manda la del grupo; si no hay, se usa la primera que exista, y
   * se copia a las órdenes que no la tengan o tengan otra distinta.
   */
  async agrupar(dto: AgruparOrdenesDto) {
    try {
      const ids = [...new Set(dto.ids)];
      const ordenes = await this.prismaThird.ordenes_compra.findMany({
        where: { id_orden_compra: { in: ids }, deleted_at: null },
        select: {
          id_orden_compra: true,
          numero_orden: true,
          grupo_id: true,
          url_cotizacion: true,
          _count: { select: { multifactura_detalle: true } },
        },
      });
      if (ordenes.length !== ids.length) {
        throw new BadRequestException(
          'Alguna de las órdenes no existe o fue eliminada',
        );
      }

      const conDetalleViejo = ordenes.filter(
        (o) => o._count.multifactura_detalle > 0,
      );
      if (conDetalleViejo.length > 0) {
        throw new BadRequestException(
          `Estas órdenes ya usan "Multifacturas" (filas de factura/guía) y no se pueden agrupar: ${conDetalleViejo.map((o) => o.numero_orden).join(', ')}`,
        );
      }

      let miembrosGrupo: {
        id_orden_compra: number;
        numero_orden: string;
        url_cotizacion: string | null;
      }[] = [];
      let grupoId = dto.grupo_id;

      if (grupoId) {
        miembrosGrupo = await this.prismaThird.ordenes_compra.findMany({
          where: { grupo_id: grupoId, deleted_at: null },
          select: {
            id_orden_compra: true,
            numero_orden: true,
            url_cotizacion: true,
          },
        });
        if (miembrosGrupo.length === 0) {
          throw new BadRequestException('La multifactura indicada no existe');
        }
        const enOtroGrupo = ordenes.filter(
          (o) => o.grupo_id && o.grupo_id !== grupoId,
        );
        if (enOtroGrupo.length > 0) {
          throw new BadRequestException(
            `Ya pertenecen a otra multifactura (sáquelas primero): ${enOtroGrupo.map((o) => o.numero_orden).join(', ')}`,
          );
        }
      } else {
        if (ordenes.length < 2) {
          throw new BadRequestException(
            'Una multifactura nueva requiere al menos 2 órdenes',
          );
        }
        const yaAgrupadas = ordenes.filter((o) => o.grupo_id);
        if (yaAgrupadas.length > 0) {
          throw new BadRequestException(
            `Ya pertenecen a una multifactura: ${yaAgrupadas.map((o) => o.numero_orden).join(', ')}`,
          );
        }
        grupoId = randomUUID();
      }

      await this.prismaThird.ordenes_compra.updateMany({
        where: { id_orden_compra: { in: ids } },
        data: { grupo_id: grupoId },
      });
      await asegurarCodigoGrupo(this.prismaThird, grupoId);

      // Cotización compartida
      const todos = [
        ...miembrosGrupo,
        ...ordenes.filter(
          (o) =>
            !miembrosGrupo.some(
              (m) => m.id_orden_compra === o.id_orden_compra,
            ),
        ),
      ];
      const urlCotizacion =
        miembrosGrupo.find((m) => m.url_cotizacion)?.url_cotizacion ??
        todos.find((o) => o.url_cotizacion)?.url_cotizacion ??
        null;
      const cotizacionReemplazada: string[] = [];
      if (urlCotizacion) {
        for (const o of todos) {
          if (o.url_cotizacion === urlCotizacion) continue;
          if (o.url_cotizacion) cotizacionReemplazada.push(o.numero_orden);
          await this.updateCotizacionUrl(o.id_orden_compra, urlCotizacion);
        }
      }

      if (this.searchService) {
        for (const o of todos) {
          this.searchService.reindexOne('ordenes_compra', o.id_orden_compra);
        }
      }
      this.websocketGateway.emitOrdenCompraUpdate();

      return {
        success: true,
        grupo_id: grupoId,
        ordenes: todos.map((o) => ({
          id_orden_compra: o.id_orden_compra,
          numero_orden: o.numero_orden,
        })),
        // Órdenes que tenían otra cotización y ahora usan la del grupo
        cotizacion_reemplazada: cotizacionReemplazada,
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      console.error('Error al agrupar órdenes de compra:', error);
      throw new BadRequestException(
        `Error al agrupar las órdenes de compra: ${error.message}`,
      );
    }
  }

  /** Saca una orden de su multifactura; si el grupo queda con una sola, se disuelve */
  async desagrupar(id: number) {
    try {
      const orden = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
        select: { grupo_id: true },
      });
      if (!orden) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }
      if (!orden.grupo_id) return { success: true };

      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { grupo_id: null },
      });
      this.searchService?.reindexOne('ordenes_compra', id);
      await this.normalizarGrupo(orden.grupo_id);
      this.websocketGateway.emitOrdenCompraUpdate();
      return { success: true };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      console.error('Error al sacar orden de compra del grupo:', error);
      throw new BadRequestException(
        `Error al sacar la orden del grupo: ${error.message}`,
      );
    }
  }

  /**
   * Crea una orden nueva junto a una existente: la existente pasa a ser parte
   * de una multifactura (o la nueva entra a la que ya tenía). Todo en una sola
   * transacción; el número de la nueva se resuelve igual que en create().
   */
  async agregarOrdenNueva(
    baseId: number,
    dto: AgregarOrdenNuevaDto,
    usuarioId: number,
  ) {
    try {
      const base = await this.prismaThird.ordenes_compra.findFirst({
        where: { id_orden_compra: baseId, deleted_at: null },
        select: {
          id_orden_compra: true,
          numero_orden: true,
          grupo_id: true,
          url_cotizacion: true,
          _count: { select: { multifactura_detalle: true } },
        },
      });
      if (!base) {
        throw new BadRequestException(
          `Orden de compra con ID ${baseId} no encontrada`,
        );
      }
      if (base._count.multifactura_detalle > 0) {
        throw new BadRequestException(
          `La orden ${base.numero_orden} ya usa "Multifacturas" (filas de factura/guía) y no se puede agrupar`,
        );
      }

      const ordenDto = dto.orden;
      const proveedor = await this.prismaThird.proveedores.findUnique({
        where: { id_proveedor: ordenDto.id_proveedor },
      });
      if (!proveedor) {
        throw new BadRequestException(
          `Proveedor con ID ${ordenDto.id_proveedor} no encontrado`,
        );
      }
      for (const item of ordenDto.items) {
        const itemDB = await this.prismaThird.listado_items_2025.findUnique({
          where: { codigo: item.codigo_item },
        });
        if (!itemDB) {
          throw new BadRequestException(
            `Item con código ${item.codigo_item} no encontrado`,
          );
        }
      }

      const tipoCambio = await this.obtenerTipoCambioSunat();
      const grupoId = base.grupo_id ?? randomUUID();

      let forzarNuevoNumero = false;
      let creada: Awaited<
        ReturnType<OrdenCompraService['crearOrdenCompraTx']>
      >;
      let numeroReasignado = false;
      for (let intento = 1; ; intento++) {
        try {
          const resultado = await this.prismaThird.$transaction(
            async (tx) => {
              await asegurarCodigoGrupo(tx, grupoId);
              if (!base.grupo_id) {
                await tx.ordenes_compra.update({
                  where: { id_orden_compra: baseId },
                  data: { grupo_id: grupoId },
                });
              }
              const asignado = await this.numeracion.prepararNumeroParaGuardar(
                tx,
                'compra',
                dto.reserva_owner,
                ordenDto.numero_orden,
                forzarNuevoNumero,
              );
              const orden = await this.crearOrdenCompraTx(
                tx,
                ordenDto,
                usuarioId,
                tipoCambio,
                asignado.numero_orden,
                grupoId,
              );
              await this.numeracion.consumirReservas(tx, 'compra', [
                ordenDto.numero_orden,
                asignado.numero_orden,
              ]);
              return { orden, reasignado: asignado.reasignado };
            },
            { timeout: 30000 },
          );
          creada = resultado.orden;
          numeroReasignado = resultado.reasignado;
          break;
        } catch (error) {
          if (this.numeracion.esViolacionUnica(error) && intento < 3) {
            forzarNuevoNumero = true;
            continue;
          }
          throw error;
        }
      }

      // La cotización del grupo (o de la orden base) pasa a la nueva
      const urlCotizacion =
        base.url_cotizacion ??
        (base.grupo_id
          ? (
              await this.prismaThird.ordenes_compra.findFirst({
                where: {
                  grupo_id: base.grupo_id,
                  deleted_at: null,
                  url_cotizacion: { not: null },
                },
                select: { url_cotizacion: true },
              })
            )?.url_cotizacion
          : null);
      if (urlCotizacion) {
        await this.updateCotizacionUrl(creada.id_orden_compra, urlCotizacion);
      }

      this.searchService?.reindexOne('ordenes_compra', baseId);
      this.searchService?.reindexOne(
        'ordenes_compra',
        creada.id_orden_compra,
      );
      this.websocketGateway.emitOrdenCompraUpdate();

      return {
        success: true,
        message: 'Orden de compra creada y agregada a la multifactura',
        grupo_id: grupoId,
        data: creada,
        numero_orden: creada.numero_orden,
        numero_reasignado: numeroReasignado,
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      console.error('Error al agregar orden de compra nueva al grupo:', error);
      throw new BadRequestException(
        `Error al crear la orden de compra en la multifactura: ${error.message}`,
      );
    }
  }

  /** Inserta la orden y sus detalles dentro de una transacción ya abierta */
  async crearOrdenCompraTx(
    tx: Parameters<Parameters<PrismaThirdService['$transaction']>[0]>[0],
    createOrdenCompraDto: CreateOrdenCompraDto,
    usuarioId: number,
    tipoCambio: number,
    numeroOrden: string,
    grupoId?: string,
  ) {
    {
      {
        // Crear la orden de compra (el número ya viene resuelto)
        const nuevaOrden = await tx.ordenes_compra.create({
          data: {
            numero_orden: numeroOrden,
            grupo_id: grupoId ?? null,
            id_proveedor: createOrdenCompraDto.id_proveedor,
            fecha_orden: new Date(createOrdenCompraDto.fecha_orden),
            anio: new Date(createOrdenCompraDto.fecha_orden).getUTCFullYear(),
            subtotal: createOrdenCompraDto.subtotal,
            igv: createOrdenCompraDto.igv,
            total: createOrdenCompraDto.total,
            estado: createOrdenCompraDto.estado as any,
            observaciones: createOrdenCompraDto.observaciones,
            fecha_registro: new Date(createOrdenCompraDto.fecha_registro),
            registrado_por: usuarioId,
            centro_costo_nivel1: createOrdenCompraDto.centro_costo_nivel1,
            centro_costo_nivel2: createOrdenCompraDto.centro_costo_nivel2,
            centro_costo_nivel3: createOrdenCompraDto.centro_costo_nivel3,
            moneda: createOrdenCompraDto.moneda,
            id_camion: createOrdenCompraDto.unidad_id,
            retencion: createOrdenCompraDto.retencion,
            porcentaje_valor_retencion:
              createOrdenCompraDto.porcentaje_valor_retencion,
            valor_retencion: createOrdenCompraDto.valor_retencion,
            detraccion: createOrdenCompraDto.detraccion,
            porcentaje_valor_detraccion:
              createOrdenCompraDto.porcentaje_valor_detraccion,
            tipo_detraccion: createOrdenCompraDto.tipo_detraccion,
            valor_detraccion: createOrdenCompraDto.valor_detraccion,
            almacen_central: createOrdenCompraDto.almacen_central,
            condicion: createOrdenCompraDto.condicion || 'CONTADO',
            has_anticipo: createOrdenCompraDto.has_anticipo === 1,
            tiene_anticipo: createOrdenCompraDto.tiene_anticipo,
            tipo_comprobante: createOrdenCompraDto.tipo_comprobante || 'FACTURA',
            nro_rh: createOrdenCompraDto.nro_rh,
            tipo_cambio: tipoCambio,
            formato_pdf_version: 2,
          },
        });

        // Crear los detalles de la orden de compra
        const detallesCreados = await Promise.all(
          createOrdenCompraDto.items.map((item) =>
            tx.detalles_orden_compra.create({
              data: {
                id_orden_compra: nuevaOrden.id_orden_compra,
                codigo_item: item.codigo_item,
                descripcion_item: item.descripcion_item,
                cantidad_solicitada: item.cantidad_solicitada,
                precio_unitario: item.precio_unitario,
                subtotal: item.subtotal,
                centro_costo: item.centro_costo || null,
                prorrateo: item.prorrateo != null ? item.prorrateo : null,
                id_camion: item.unidad_id || null,
              },
            }),
          ),
        );

        return {
          ...nuevaOrden,
          detalles: detallesCreados,
        };
      }
    }
  }

  async getMockData(id: string): Promise<OrdenCompraData> {
    // Obtener la orden de compra con los datos del proveedor y detalles
    const ordenCompra = await this.prismaThird.ordenes_compra.findUnique({
      where: { id_orden_compra: parseInt(id) },
      include: {
        proveedores: true,
        detalles_orden_compra: {
          include: {
            listado_items_2025: true,
          },
        },
      },
    });

    if (!ordenCompra) {
      throw new Error(`Orden de compra con ID ${id} no encontrada`);
    }

    // Usar el tipo de cambio guardado en la orden
    const tipoCambio = ordenCompra.tipo_cambio
      ? parseFloat(ordenCompra.tipo_cambio.toString())
      : 0;

    // Obtener las descripciones de los centros de costo
    let nivel1Descripcion = ordenCompra.centro_costo_nivel1 || '';
    let nivel2Descripcion = ordenCompra.centro_costo_nivel2 || '';
    let nivel3Descripcion = ordenCompra.centro_costo_nivel3 || '';

    // Buscar descripción de centroproyecto (Nivel 1)
    if (ordenCompra.centro_costo_nivel1) {
      const centroproyecto = await this.prisma.centroproyecto.findFirst({
        where: { codigo: ordenCompra.centro_costo_nivel1 },
      });
      if (centroproyecto) {
        nivel1Descripcion = centroproyecto.proyecto;
      }
    }

    // Buscar descripción de fasecontrol (Nivel 2)
    if (ordenCompra.centro_costo_nivel2) {
      const fasecontrol = await this.prisma.fasecontrol.findFirst({
        where: { codigo: ordenCompra.centro_costo_nivel2 },
      });
      if (fasecontrol && fasecontrol.descripcion) {
        nivel2Descripcion = fasecontrol.descripcion;
      }
    }

    // Buscar descripción de rubro (Nivel 3)
    if (ordenCompra.centro_costo_nivel3) {
      const rubro = await this.prisma.rubro.findFirst({
        where: { codigo: ordenCompra.centro_costo_nivel3 },
      });
      if (rubro) {
        nivel3Descripcion = rubro.descripcion;
      }
    }

    // Obtener datos del camión si existe id_camion
    let placaCamion = '';
    let placaMaquinaria = '';

    if (ordenCompra.id_camion) {
      const camion = await this.prisma.camiones.findUnique({
        where: { id_camion: ordenCompra.id_camion },
      });

      if (camion) {
        if (camion.tipo === 'CAMION') {
          placaCamion = camion.placa;
          placaMaquinaria = ''; // Dejar vacío
        } else if (camion.tipo === 'MAQUINARIA') {
          placaCamion = ''; // Dejar vacío
          placaMaquinaria = camion.placa;
        }
      }
    }

    // Obtener las placas de los vehículos asignados a cada ítem (formato v2)
    const idsCamionItems = [
      ...new Set(
        ordenCompra.detalles_orden_compra
          .map((detalle) => detalle.id_camion)
          .filter((id): id is number => !!id),
      ),
    ];
    const camionesItems = idsCamionItems.length
      ? await this.prisma.camiones.findMany({
          where: { id_camion: { in: idsCamionItems } },
        })
      : [];
    const placaPorIdCamion = new Map(
      camionesItems.map((camion) => [camion.id_camion, camion.placa]),
    );

    const proveedor = ordenCompra.proveedores;

    let nombreRegistrador = '';
    if (ordenCompra.registrado_por) {
      const usuario = await this.prismaThird.usuarios.findUnique({
        where: { id: ordenCompra.registrado_por },
        select: { nombre: true },
      });
      nombreRegistrador = usuario?.nombre || '';
    }

    let nombreEditor = '';
    if ((ordenCompra as any).editado_por) {
      const editor = await this.prismaThird.usuarios.findUnique({
        where: { id: (ordenCompra as any).editado_por },
        select: { nombre: true },
      });
      nombreEditor = editor?.nombre || '';
    }

    const grupoCodigo = ordenCompra.grupo_id
      ? (
          await obtenerCodigosGrupos(this.prismaThird, [ordenCompra.grupo_id])
        ).get(ordenCompra.grupo_id)
      : undefined;

    const creadoEn = ordenCompra.fecha_registro
      ? dayjs(ordenCompra.fecha_registro).format('DD/MM/YYYY')
      : '';
    const editadoEn = (ordenCompra as any).fecha_edicion
      ? dayjs((ordenCompra as any).fecha_edicion).format('DD/MM/YYYY')
      : '';

    // Formatear fecha_orden a DD/MM/YYYY (campo DATE, leer en UTC para evitar desfase de zona horaria)
    const fechaEmisionFormateada = dayjs
      .utc(ordenCompra.fecha_orden)
      .format('DD/MM/YYYY');

    return {
      header: {
        og: ordenCompra.numero_orden,
        fechaEmision: fechaEmisionFormateada,
        ruc: '20603739061',
        creadoPor: nombreRegistrador,
        creadoEn,
        multifactura: grupoCodigo,
        editadoPor: nombreEditor || undefined,
        editadoEn: editadoEn || undefined,
      },
      datosProveedor: {
        empresa: proveedor.nombre_proveedor,
        ruc: proveedor.ruc || '',
        atencion: proveedor.contacto || '',
        telefono: proveedor.telefono || '',
      },
      datosOrdenCompra: {
        direccion:
          'CALLE LOS ANDES NRO. 155 URB. SAN GREGORIO LIMA - LIMA - ATE',
        condicion: ordenCompra.condicion || 'CONTADO',
        moneda: ordenCompra.moneda || '',
        tipoCambio: tipoCambio, // Usar el tipo de cambio de venta
        almacenCentral: ordenCompra.almacen_central?.toUpperCase() === 'SI',
      },
      observacion: {
        nivel1: nivel1Descripcion,
        nivel2: nivel2Descripcion,
        nivel3: nivel3Descripcion,
        observaciones: ordenCompra.observaciones || '',
        cuentaBancaria: proveedor.numero_cuenta_bancaria || '',
        placaCamion,
        placaMaquinaria,
      },
      detalleItems: ordenCompra.detalles_orden_compra.map((detalle, index) => ({
        numero: index + 1,
        descripcion: detalle.descripcion_item,
        codigo: detalle.codigo_item,
        unidadMedida: detalle.listado_items_2025.u_m || 'UND',
        cantidad: parseFloat(detalle.cantidad_solicitada.toString()),
        valorUnitario: parseFloat(detalle.precio_unitario.toString()),
        subTotal: parseFloat(detalle.subtotal.toString()),
        centroCosto: detalle.centro_costo || '',
        prorrateo: detalle.prorrateo
          ? parseFloat(detalle.prorrateo.toString())
          : null,
        placaVehiculo: detalle.id_camion
          ? placaPorIdCamion.get(detalle.id_camion) || ''
          : '',
      })),
      totales: (() => {
        const subtotal = parseFloat(ordenCompra.subtotal?.toString() || '0');
        const igv = parseFloat(ordenCompra.igv?.toString() || '0');
        const total = parseFloat(ordenCompra.total?.toString() || '0');

        // Verificar si hay retención o detracción (solo uno puede estar activo)
        const tieneRetencion = ordenCompra.retencion?.toUpperCase() === 'SI';
        const tieneDetraccion = ordenCompra.detraccion?.toUpperCase() === 'SI';

        // Calcular retención
        const retencionPorcentaje = ordenCompra.porcentaje_valor_retencion
          ? parseFloat(ordenCompra.porcentaje_valor_retencion)
          : 3;
        const retencionMonto = tieneRetencion
          ? (total * retencionPorcentaje) / 100
          : 0;

        // Calcular detracción
        const detraccionPorcentaje = ordenCompra.porcentaje_valor_detraccion
          ? parseFloat(ordenCompra.porcentaje_valor_detraccion)
          : 3;
        const detraccionMonto = tieneDetraccion
          ? (total * detraccionPorcentaje) / 100
          : 0;

        // Neto a pagar: total - (retención o detracción)
        const descuento = tieneRetencion ? retencionMonto : detraccionMonto;
        const netoAPagar = total - descuento;

        // Verificar si hay anticipo
        const tieneAnticipo = ordenCompra.has_anticipo === true;

        return {
          subtotal,
          igv,
          total,
          tieneRetencion,
          retencionPorcentaje,
          retencionMonto,
          tieneDetraccion,
          detraccionPorcentaje,
          detraccionMonto,
          netoAPagar,
          tieneAnticipo,
        };
      })(),
      firmas: {
        generaOrden: '',
        jefeAdministrativo: '',
        gerencia: '',
        jefeProyectos: '',
      },
      formatoVersion: ordenCompra.formato_pdf_version,
      firmaGenera: ordenCompra.firma_genera,
    };
  }

  async generatePDF(
    ordenData: OrdenCompraData,
    firma?: string,
  ): Promise<Buffer> {
    // Imágenes de firma disponibles. lineaY/lineaX = posición (proporción) de la
    // línea interna de la imagen, para alinearla con la línea de firma del PDF.
    const FIRMAS_IMG: Record<
      string,
      { archivo: string; ancho: number; alto: number; lineaY: number; lineaX: number }
    > = {
      vladimir: { archivo: 'firma1.png', ancho: 1260, alto: 832, lineaY: 0.613, lineaX: 0.6 },
      raul: { archivo: 'firma2.png', ancho: 788, alto: 525, lineaY: 0.596, lineaX: 0.48 },
    };
    // El query param (si viene) manda; si no, la firma guardada en la orden
    const firmaSel = firma ?? ordenData.firmaGenera ?? undefined;
    const firmaImg = firmaSel ? FIRMAS_IMG[firmaSel] : undefined;
    const firmaPath = firmaImg
      ? path.join(__dirname, '..', 'assets', firmaImg.archivo)
      : null;
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'A4',
          margin: 40,
        });

        const chunks: Buffer[] = [];

        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        // ==================== HEADER ====================
        let yPos = 40;

        // Logo (izquierda)
        const logoPath = path.join(
          __dirname,
          '..',
          'assets',
          'nuevo_ayala_logo.png',
        );
        doc.image(logoPath, 40, yPos, {
          fit: [95, 95],
          align: 'center',
          valign: 'center',
        });

        // Título (izquierda) - alineado verticalmente con el logo
        doc
          .fontSize(16)
          .font('Helvetica-Bold')
          .text('MAQUINARIAS AYALA S.A.C.', 150, yPos + 10);

        // Dirección (izquierda) - debajo del título
        doc.fontSize(8).font('Helvetica');
        doc.text(
          'CALLE LOS ANDES NRO. 155 URB. SAN GREGORIO LIMA - LIMA - ATE',
          150,
          yPos + 30,
          {
            width: 240,
          },
        );

        // ORDEN DE COMPRA (derecha)
        doc
          .fontSize(12)
          .font('Helvetica-Bold')
          .text('ORDEN DE COMPRA', 400, yPos + 5, {
            align: 'center',
            width: 155,
          });

        // Tabla de header derecha
        const headerBoxX = 400;
        const headerBoxY = yPos + 25;
        const headerBoxWidth = 155;

        const hasEdit = !!ordenData.header.editadoPor;
        const tieneMultifactura = !!ordenData.header.multifactura;
        const boxHeight =
          78 + (tieneMultifactura ? 13 : 0) + (hasEdit ? 26 : 0);
        this.drawBox(doc, headerBoxX, headerBoxY, headerBoxWidth, boxHeight);

        doc.fontSize(8).font('Helvetica');
        doc.text('OC:', headerBoxX + 5, headerBoxY + 5);
        doc.text(ordenData.header.og, headerBoxX + 80, headerBoxY + 5);

        doc.text('Fecha de emisión:', headerBoxX + 5, headerBoxY + 20);
        doc.text(
          ordenData.header.fechaEmision,
          headerBoxX + 80,
          headerBoxY + 20,
        );

        doc.text('RUC:', headerBoxX + 5, headerBoxY + 35);
        doc.text(ordenData.header.ruc, headerBoxX + 80, headerBoxY + 35);

        doc.text('Creado por:', headerBoxX + 5, headerBoxY + 50);
        doc.text(
          ordenData.header.creadoPor || '',
          headerBoxX + 80,
          headerBoxY + 50,
        );

        doc.text('F. creación:', headerBoxX + 5, headerBoxY + 63);
        doc.text(
          ordenData.header.creadoEn || '',
          headerBoxX + 80,
          headerBoxY + 63,
        );

        // Filas opcionales bajo "F. creación": la fila siguiente baja 13 pt
        let filaExtraY = headerBoxY + 76;
        if (tieneMultifactura) {
          doc.text('Multifactura:', headerBoxX + 5, filaExtraY);
          doc.font('Helvetica-Bold');
          doc.text(ordenData.header.multifactura || '', headerBoxX + 80, filaExtraY);
          doc.font('Helvetica');
          filaExtraY += 13;
        }

        if (hasEdit) {
          doc.text('Editado por:', headerBoxX + 5, filaExtraY);
          doc.text(
            ordenData.header.editadoPor || '',
            headerBoxX + 80,
            filaExtraY,
          );

          doc.text('F. edición:', headerBoxX + 5, filaExtraY + 13);
          doc.text(
            ordenData.header.editadoEn || '',
            headerBoxX + 80,
            filaExtraY + 13,
          );
        }

        yPos = headerBoxY + boxHeight + 10;

        // ==================== DATOS DEL PROVEEDOR ====================
        this.drawSectionHeader(doc, 40, yPos, 'DATOS DEL PROVEEDOR', 515);
        yPos += 20;

        doc.fontSize(8).font('Helvetica');
        doc.text('EMPRESA:', 40, yPos);
        doc.text(ordenData.datosProveedor.empresa, 100, yPos);

        doc.text('RUC:', 40, yPos + 15);
        doc.text(ordenData.datosProveedor.ruc, 100, yPos + 15);

        doc.text('ATENCIÓN:', 40, yPos + 30);
        doc.text(ordenData.datosProveedor.atencion, 100, yPos + 30);

        doc.text('TELÉFONO:', 40, yPos + 45);
        doc.text(ordenData.datosProveedor.telefono || '', 100, yPos + 45);

        yPos += 70;

        // ==================== DATOS ORDEN DE COMPRA ====================
        this.drawSectionHeader(doc, 40, yPos, 'DATOS ORDEN DE COMPRA', 515);
        yPos += 20;

        doc.fontSize(8).font('Helvetica');
        doc.text('DIRECCIÓN:', 40, yPos);
        doc.text(ordenData.datosOrdenCompra.direccion, 100, yPos, {
          width: 450,
        });

        doc.text('CONDICIÓN:', 40, yPos + 15);
        doc.text(ordenData.datosOrdenCompra.condicion, 100, yPos + 15);

        doc.text('MONEDA:', 40, yPos + 30);

        // Si la moneda es DOLARES, mostrar solo cuadro rojo, sino mostrar texto normal
        if (ordenData.datosOrdenCompra.moneda.toUpperCase().includes('DOLAR')) {
          this.drawHighlightBox(doc, 100, yPos + 30, 60, 15, '#FF0000');
          doc.fontSize(9).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text('DOLARES', 100, yPos + 33, {
            width: 60,
            align: 'center',
          });
          doc.fillColor('#000000');
        } else {
          doc.fontSize(8).font('Helvetica');
          doc.text(ordenData.datosOrdenCompra.moneda, 100, yPos + 30);
        }

        // Mostrar tipo de cambio en amarillo solo si la moneda es DOLARES
        if (
          ordenData.datosOrdenCompra.moneda.toUpperCase().includes('DOLAR') &&
          ordenData.datosOrdenCompra.tipoCambio
        ) {
          this.drawHighlightBox(doc, 200, yPos + 25, 75, 20, '#FFFF00');
          doc
            .fontSize(9)
            .font('Helvetica-Bold')
            .fillColor('#000000')
            .text(
              `T/C: ${ordenData.datosOrdenCompra.tipoCambio.toFixed(3)}`,
              200,
              yPos + 30,
              {
                width: 75,
                align: 'center',
              },
            );
        }

        yPos += 50;

        // Mostrar cuadro rojo ALMACEN CENTRAL si almacen_central es 'SI'
        if (ordenData.datosOrdenCompra.almacenCentral) {
          this.drawHighlightBox(doc, 40, yPos, 180, 25, '#FF0000');
          doc.fontSize(12).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text('ALMACEN CENTRAL', 40, yPos + 6, {
            width: 180,
            align: 'center',
          });
          doc.fillColor('#000000');
          yPos += 35;
        } else {
          yPos += 10;
        }

        // ==================== OBSERVACIÓN ====================
        this.drawSectionHeader(doc, 40, yPos, 'OBSERVACIÓN', 515);
        yPos += 20;

        // Formato v1 (legado): placa/máquina en cabecera. Formato v2: vehículo por ítem.
        const esFormatoV2 = ordenData.formatoVersion === 2;

        // Tabla de niveles (5 columnas: A=Centro de Costos, B+C=Nivel 1, D=Nivel 2, E=Nivel 3)
        const nivelTableHeaders = [
          'Centro de Costos',
          'NIVEL 1',
          '', // Columna C (parte de Nivel 1)
          'NIVEL 2',
          'NIVEL 3',
        ];
        const nivelColWidths = [115, 85, 40, 137.5, 137.5]; // Total: 515 - Nivel 1 aumentado a 125px

        yPos = this.drawNivelesTable(
          doc,
          40,
          yPos,
          nivelTableHeaders,
          nivelColWidths,
          ordenData.observacion,
          !esFormatoV2, // v1: mostrar fila PLACA/MAQUINA; v2: se omite (ahora es por ítem)
        );

        yPos += 10;

        // ==================== DETALLE DE LA ORDEN DE COMPRA ====================
        this.drawSectionHeader(
          doc,
          40,
          yPos,
          'DETALLE DE LA ORDEN DE COMPRA',
          515,
        );
        yPos += 20;

        const detalleHeaders = esFormatoV2
          ? [
              'N°',
              'DESCRIPCIÓN',
              'CENTRO COSTO',
              'VEHICULO',
              'PRORRATEO',
              'CÓDIGO',
              'U/M',
              'CANT.',
              'VALOR UNIT',
              'SUB TOTAL',
            ]
          : [
              'N°',
              'DESCRIPCIÓN',
              'CENTRO COSTO',
              'PRORRATEO',
              'CÓDIGO',
              'U/M',
              'CANT.',
              'VALOR UNIT',
              'SUB TOTAL',
            ];
        const detalleColWidths = esFormatoV2
          ? [22, 105, 60, 45, 55, 45, 38, 28, 58, 59]
          : [22, 120, 60, 55, 55, 38, 28, 68, 69];

        yPos = this.drawDetalleTable(
          doc,
          40,
          yPos,
          detalleHeaders,
          detalleColWidths,
          ordenData.detalleItems,
          esFormatoV2,
        );

        yPos += 5; // Reducido de 10 a 5 para optimizar espacio

        // ==================== VERIFICAR ESPACIO PARA TOTALES Y FIRMAS ====================
        // Calcular espacio necesario para totales y firmas (ajustado según logs reales)
        const espacioNecesarioTotales = 90; // Espacio para totales + retención/detracción + anticipo
        const espacioNecesarioFirmas = 40; // Espacio para firmas
        const espacioTotal =
          espacioNecesarioTotales +
          espacioNecesarioFirmas +
          (firmaPath ? 25 : 0); // +25 si lleva imagen de firma // Total: 130
        const alturaPagina = 792; // Altura de página A4 en puntos
        const margenInferior = 40; // Margen inferior

        // DEBUG: Log de cálculos de espacio
        console.log('📊 VERIFICACIÓN DE ESPACIO PARA TOTALES Y FIRMAS:');
        console.log(`   yPos actual: ${yPos}`);
        console.log(`   Espacio necesario total: ${espacioTotal}`);
        console.log(`   yPos + espacioTotal: ${yPos + espacioTotal}`);
        console.log(
          `   Límite (alturaPagina - margenInferior): ${alturaPagina - margenInferior}`,
        );
        console.log(
          `   ¿Necesita nueva página?: ${yPos + espacioTotal > alturaPagina - margenInferior}`,
        );

        // Si no hay suficiente espacio, agregar nueva página
        if (yPos + espacioTotal > alturaPagina - margenInferior) {
          console.log('⚠️ Moviendo totales y firmas a nueva página');
          doc.addPage({
            size: 'A4',
            margin: 40,
          });
          yPos = 40; // Reiniciar posición Y al inicio de la nueva página
        } else {
          console.log('✅ Totales y firmas caben en la página actual');
        }

        // ==================== TOTALES ====================
        const totalesX = 425;

        doc.fontSize(8).font('Helvetica');
        doc.text('Subtotal:', totalesX, yPos);
        doc.text(ordenData.totales.subtotal.toFixed(2), totalesX + 80, yPos, {
          align: 'right',
          width: 50,
        });

        doc.text('Igvtotal:', totalesX, yPos + 15);
        doc.text(ordenData.totales.igv.toFixed(2), totalesX + 80, yPos + 15, {
          align: 'right',
          width: 50,
        });

        doc.text('Total:', totalesX, yPos + 30);
        doc.text(ordenData.totales.total.toFixed(2), totalesX + 80, yPos + 30, {
          align: 'right',
          width: 50,
        });

        yPos += 50;

        // Determinar qué mostrar: Retención, Detracción o Anticipo
        const tieneRetencion = ordenData.totales.tieneRetencion;
        const tieneDetraccion = ordenData.totales.tieneDetraccion;
        const tieneAnticipo = ordenData.totales.tieneAnticipo;

        // Determinar el tipo de descuento y su texto
        const tieneDescuento = tieneRetencion || tieneDetraccion;
        const textoDescuento = tieneRetencion ? 'RETENCIÓN' : 'DETRACCIÓN';
        const porcentajeDescuento = tieneRetencion
          ? ordenData.totales.retencionPorcentaje
          : ordenData.totales.detraccionPorcentaje;
        const montoDescuento = tieneRetencion
          ? ordenData.totales.retencionMonto
          : ordenData.totales.detraccionMonto;

        // Mostrar cuadros según lo que esté activo
        if (tieneDescuento && tieneAnticipo) {
          // Cuadro de RETENCIÓN/DETRACCIÓN (izquierda)
          this.drawHighlightBox(doc, 40, yPos - 5, 150, 25, '#FF0000');
          doc.fontSize(14).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text(textoDescuento, 40, yPos + 1, {
            width: 150,
            align: 'center',
          });
          doc.fillColor('#000000');

          // Cuadro de ANTICIPO (derecha)
          this.drawHighlightBox(doc, 200, yPos - 5, 150, 25, '#FF0000');
          doc.fontSize(14).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text('ANTICIPO', 200, yPos + 1, {
            width: 150,
            align: 'center',
          });
          doc.fillColor('#000000');
        } else if (tieneDescuento) {
          // Solo RETENCIÓN o DETRACCIÓN
          this.drawHighlightBox(doc, 40, yPos - 5, 150, 25, '#FF0000');
          doc.fontSize(14).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text(textoDescuento, 40, yPos + 1, {
            width: 150,
            align: 'center',
          });
          doc.fillColor('#000000');
        } else if (tieneAnticipo) {
          // Solo ANTICIPO
          this.drawHighlightBox(doc, 40, yPos - 5, 150, 25, '#FF0000');
          doc.fontSize(14).font('Helvetica-Bold').fillColor('#FFFFFF');
          doc.text('ANTICIPO', 40, yPos + 1, {
            width: 150,
            align: 'center',
          });
          doc.fillColor('#000000');
        }

        // Mostrar valores de retención o detracción si están activos
        if (tieneDescuento) {
          doc.fontSize(8).font('Helvetica');
          doc.text(
            `${textoDescuento === 'RETENCIÓN' ? 'Retención' : 'Detracción'} ${porcentajeDescuento}%:`,
            totalesX,
            yPos,
          );
          doc.text(montoDescuento.toFixed(2), totalesX + 80, yPos, {
            align: 'right',
            width: 50,
          });

          doc.text('Neto a pagar:', totalesX, yPos + 15);
          this.drawHighlightBox(
            doc,
            totalesX + 95,
            yPos + 10,
            40,
            15,
            '#FFFF00',
          );
          doc
            .font('Helvetica-Bold')
            .text(
              ordenData.totales.netoAPagar.toFixed(2),
              totalesX + 95,
              yPos + 15,
              { align: 'center', width: 40 },
            );

          yPos += 45; // Reducido de 60 a 45
        } else {
          // Si no hay retención ni detracción, mostrar el total como neto a pagar
          doc.fontSize(8).font('Helvetica');
          doc.text('Neto a pagar:', totalesX, yPos);
          this.drawHighlightBox(
            doc,
            totalesX + 95,
            yPos - 5,
            40,
            15,
            '#FFFF00',
          );
          doc
            .font('Helvetica-Bold')
            .text(ordenData.totales.total.toFixed(2), totalesX + 95, yPos, {
              align: 'center',
              width: 40,
            });

          yPos += 25; // Reducido de 35 a 25
        }

        yPos += 20 + (firmaPath ? 25 : 0); // Espacio antes de las firmas

        // ==================== FIRMAS ====================
        // 4 firmas en una sola fila
        const pageWidth = 515; // Ancho total del contenido
        const firmaWidth = 110; // Ancho de cada firma
        const spacingBetween = 15; // Espacio entre firmas
        const totalFirmasWidth = firmaWidth * 4 + spacingBetween * 3;
        const startX = 40 + (pageWidth - totalFirmasWidth) / 2; // Centrar las 4 firmas

        const firmaLineY = yPos;

        doc.fontSize(8).font('Helvetica');

        // Firma 1: Genera orden
        const firma1X = startX;
        if (firmaPath) {
          // La imagen trae su propia línea, nombre y cargo: su línea interna
          // se alinea con la línea de firma del PDF.
          const imgW = 100;
          const imgH = imgW * (firmaImg!.alto / firmaImg!.ancho);
          const centroX = firma1X + firmaWidth / 2;
          doc.image(
            firmaPath,
            centroX - imgW * firmaImg!.lineaX,
            firmaLineY - imgH * firmaImg!.lineaY,
            { width: imgW },
          );
        } else {
          doc
            .moveTo(firma1X, firmaLineY)
            .lineTo(firma1X + firmaWidth, firmaLineY)
            .stroke();
          doc.text('Genera orden', firma1X, firmaLineY + 10, {
            width: firmaWidth,
            align: 'center',
          });
        }
        if (ordenData.firmas.generaOrden) {
          doc
            .font('Helvetica-Bold')
            .text(ordenData.firmas.generaOrden, firma1X, firmaLineY + 25, {
              width: firmaWidth,
              align: 'center',
            });
          doc.font('Helvetica');
        }

        // Firma 2: Jefe Administrativo
        const firma2X = firma1X + firmaWidth + spacingBetween;
        doc
          .moveTo(firma2X, firmaLineY)
          .lineTo(firma2X + firmaWidth, firmaLineY)
          .stroke();
        doc.text('Jefe Administrativo', firma2X, firmaLineY + 10, {
          width: firmaWidth,
          align: 'center',
        });
        if (ordenData.firmas.jefeAdministrativo) {
          doc
            .font('Helvetica-Bold')
            .text(
              ordenData.firmas.jefeAdministrativo,
              firma2X,
              firmaLineY + 25,
              {
                width: firmaWidth,
                align: 'center',
              },
            );
          doc.font('Helvetica');
        }

        // Firma 3: Gerencia
        const firma3X = firma2X + firmaWidth + spacingBetween;
        doc
          .moveTo(firma3X, firmaLineY)
          .lineTo(firma3X + firmaWidth, firmaLineY)
          .stroke();
        doc.text('Gerencia', firma3X, firmaLineY + 10, {
          width: firmaWidth,
          align: 'center',
        });
        if (ordenData.firmas.gerencia) {
          doc
            .font('Helvetica-Bold')
            .text(ordenData.firmas.gerencia, firma3X, firmaLineY + 25, {
              width: firmaWidth,
              align: 'center',
            });
          doc.font('Helvetica');
        }

        // Firma 4: Jefe de Proyectos
        const firma4X = firma3X + firmaWidth + spacingBetween;
        doc
          .moveTo(firma4X, firmaLineY)
          .lineTo(firma4X + firmaWidth, firmaLineY)
          .stroke();
        doc.text('Jefe de Proyectos', firma4X, firmaLineY + 10, {
          width: firmaWidth,
          align: 'center',
        });
        if (ordenData.firmas.jefeProyectos) {
          doc
            .font('Helvetica-Bold')
            .text(ordenData.firmas.jefeProyectos, firma4X, firmaLineY + 25, {
              width: firmaWidth,
              align: 'center',
            });
          doc.font('Helvetica');
        }

        doc.end();
      } catch (error) {
        reject(error);
      }
    });
  }

  private drawBox(
    doc: PDFKit.PDFDocument,
    x: number,
    y: number,
    width: number,
    height: number,
  ) {
    doc.rect(x, y, width, height).stroke();
  }

  private drawHighlightBox(
    doc: PDFKit.PDFDocument,
    x: number,
    y: number,
    width: number,
    height: number,
    color: string,
  ) {
    doc.fillColor(color).rect(x, y, width, height).fill();
    doc.strokeColor('#000000').rect(x, y, width, height).stroke();
    doc.fillColor('#000000');
  }

  private drawSectionHeader(
    doc: PDFKit.PDFDocument,
    x: number,
    y: number,
    title: string,
    width: number,
  ) {
    doc.fillColor('#8B4513').rect(x, y, width, 15).fill();
    doc.fillColor('#FFFFFF').fontSize(9).font('Helvetica-Bold');
    doc.text(title, x + 5, y + 3, { width: width - 10 });
    doc.fillColor('#000000');
  }

  private drawNivelesTable(
    doc: PDFKit.PDFDocument,
    startX: number,
    startY: number,
    headers: string[],
    colWidths: number[],
    data: any,
    mostrarPlacaMaquina: boolean = true,
  ): number {
    let currentY = startY;
    const baseRowHeight = 18;

    // Posiciones X reutilizadas en todas las filas
    const xNivel2 = startX + colWidths[0] + colWidths[1] + colWidths[2];
    const xNivel3 = xNivel2 + colWidths[3];

    // ===== FILA - PLACA / MAQUINA (solo formato v1: en v2 la unidad va por ítem) =====
    if (mostrarPlacaMaquina) {
      // Columna A: "PLACA" (negrita)
      doc.rect(startX, currentY, colWidths[0], baseRowHeight).stroke();
      doc.fontSize(9).font('Helvetica-Bold');
      doc.text('PLACA', startX + 2, currentY + 5, {
        width: colWidths[0] - 4,
        align: 'center',
      });

      // Columnas B+C: Placa del camión (combinadas horizontalmente)
      const placaWidth = colWidths[1] + colWidths[2];
      doc
        .rect(startX + colWidths[0], currentY, placaWidth, baseRowHeight)
        .stroke();
      doc.fontSize(9).font('Helvetica');
      doc.text(
        data.placaCamion || '',
        startX + colWidths[0] + 2,
        currentY + 5,
        {
          width: placaWidth - 4,
          align: 'center',
        },
      );

      // Columna D: "MAQUINA" (negrita sin fondo de color)
      doc.rect(xNivel2, currentY, colWidths[3], baseRowHeight).stroke();
      doc.fontSize(9).font('Helvetica-Bold');
      doc.text('MAQUINA', xNivel2 + 2, currentY + 5, {
        width: colWidths[3] - 4,
        align: 'center',
      });

      // Columna E: Placa de la maquinaria
      doc.rect(xNivel3, currentY, colWidths[4], baseRowHeight).stroke();
      doc.fontSize(9).font('Helvetica');
      doc.text(data.placaMaquinaria || '', xNivel3 + 2, currentY + 5, {
        width: colWidths[4] - 4,
        align: 'center',
      });

      currentY += baseRowHeight;
    }

    // ===== FILA 4 - CTA BCP: =====
    // Columna A: "CTA BCP:"
    doc.rect(startX, currentY, colWidths[0], baseRowHeight).stroke();
    doc.fontSize(9).font('Helvetica-Bold');
    doc.text('CTA BCP:', startX + 5, currentY + 5, {
      width: colWidths[0] - 10,
      align: 'left',
    });

    // Columnas B+C+D+E: número de cuenta bancaria del proveedor
    const ctaBcpWidth =
      colWidths[1] + colWidths[2] + colWidths[3] + colWidths[4];
    doc
      .rect(startX + colWidths[0], currentY, ctaBcpWidth, baseRowHeight)
      .stroke();
    doc.fontSize(9).font('Helvetica');
    doc.text(
      data.cuentaBancaria || '',
      startX + colWidths[0] + 2,
      currentY + 5,
      {
        width: ctaBcpWidth - 4,
        align: 'center',
      },
    );

    currentY += baseRowHeight;

    // ===== FILA 5 - OBSERVACION: / Observaciones =====
    // Calcular altura necesaria para las observaciones
    const obsWidth = colWidths[1] + colWidths[2] + colWidths[3] + colWidths[4];
    const obsLines = this.calculateTextLines(
      doc,
      data.observaciones || '',
      obsWidth - 4,
      9,
    );
    const row5Height = Math.max(baseRowHeight, obsLines * 12 + 6);

    // Columna A: "OBSERVACION:"
    doc.rect(startX, currentY, colWidths[0], row5Height).stroke();
    doc.fontSize(9).font('Helvetica-Bold');
    doc.text('OBSERVACION:', startX + 5, currentY + 5, {
      width: colWidths[0] - 10,
      align: 'left',
    });

    // Columnas B+C+D+E: Observaciones de la orden (todas combinadas)
    doc.rect(startX + colWidths[0], currentY, obsWidth, row5Height).stroke();
    doc.fontSize(9).font('Helvetica');
    doc.text(
      data.observaciones || '',
      startX + colWidths[0] + 2,
      currentY + 5,
      {
        width: obsWidth - 4,
        align: 'center',
      },
    );

    currentY += row5Height;

    return currentY;
  }

  /**
   * Calcula cuántas líneas necesitará un texto dado un ancho específico
   */
  private calculateTextLines(
    doc: PDFKit.PDFDocument,
    text: string,
    maxWidth: number,
    fontSize: number,
  ): number {
    if (!text || text.trim() === '') return 1;

    doc.fontSize(fontSize);
    const words = text.split(' ');
    let lines = 1;
    let currentLine = '';

    for (const word of words) {
      const testLine = currentLine ? `${currentLine} ${word}` : word;
      const testWidth = doc.widthOfString(testLine);

      if (testWidth > maxWidth && currentLine !== '') {
        lines++;
        currentLine = word;
      } else {
        currentLine = testLine;
      }
    }

    return lines;
  }

  private drawDetalleTable(
    doc: PDFKit.PDFDocument,
    startX: number,
    startY: number,
    headers: string[],
    colWidths: number[],
    items: DetalleItem[],
    mostrarVehiculo: boolean = false,
  ): number {
    let currentY = startY;
    const baseRowHeight = 18;
    const fontSize = 7;
    const descripcionFontSize = 6; // Tamaño más pequeño para descripciones

    const drawHeaders = () => {
      let headerX = startX;
      headers.forEach((header, index) => {
        doc.rect(headerX, currentY, colWidths[index], baseRowHeight).stroke();
        doc.fontSize(fontSize).font('Helvetica-Bold');
        doc.text(header, headerX + 2, currentY + 5, {
          width: colWidths[index] - 4,
          align: 'center',
        });
        headerX += colWidths[index];
      });
      currentY += baseRowHeight;
    };

    // Headers
    let currentX = startX;
    drawHeaders();

    // Data rows
    items.forEach((item) => {
      currentX = startX;
      const rowData = mostrarVehiculo
        ? [
            item.numero.toString(),
            item.descripcion,
            item.centroCosto || '',
            item.placaVehiculo || '',
            item.prorrateo != null ? item.prorrateo.toFixed(2) + '%' : '',
            item.codigo,
            item.unidadMedida,
            item.cantidad.toString(),
            item.valorUnitario.toFixed(4),
            item.subTotal.toFixed(4),
          ]
        : [
            item.numero.toString(),
            item.descripcion,
            item.centroCosto || '',
            item.prorrateo != null ? item.prorrateo.toFixed(2) + '%' : '',
            item.codigo,
            item.unidadMedida,
            item.cantidad.toString(),
            item.valorUnitario.toFixed(4),
            item.subTotal.toFixed(4),
          ];

      // Calcular la altura necesaria para descripción y centro costo
      doc.fontSize(descripcionFontSize).font('Helvetica');
      const descripcionLines = this.calculateTextLines(
        doc,
        item.descripcion,
        colWidths[1] - 4,
        descripcionFontSize,
      );
      doc.fontSize(fontSize).font('Helvetica');
      const centroCostoLines = this.calculateTextLines(
        doc,
        item.centroCosto || '',
        colWidths[2] - 4,
        fontSize,
      );
      const rowHeight = Math.max(
        baseRowHeight,
        descripcionLines * 8 + 6,
        centroCostoLines * 9 + 6,
      );

      // Si la fila no cabe, saltar de página manualmente y repetir encabezados.
      // Sin esto PDFKit agrega una página nueva por cada celda que cae bajo el margen.
      const limiteInferior = doc.page.height - doc.page.margins.bottom;
      if (currentY + rowHeight > limiteInferior) {
        doc.addPage({ size: 'A4', margin: 40 });
        currentY = doc.page.margins.top;
        drawHeaders();
      }

      // Dibujar las celdas con la altura calculada
      rowData.forEach((cell, index) => {
        doc.rect(currentX, currentY, colWidths[index], rowHeight).stroke();

        // Usar tamaño de fuente diferente para descripción
        const cellFontSize = index === 1 ? descripcionFontSize : fontSize;
        doc.fontSize(cellFontSize).font('Helvetica');

        const align =
          index === 0
            ? 'center'
            : index === 1 || index === 2
              ? 'left'
              : 'right';

        // Calcular la posición Y centrada verticalmente para celdas que no son descripción
        const textY =
          index === 1 || index === 2
            ? currentY + 3 // Descripción y Centro Costo: empezar desde arriba
            : currentY + rowHeight / 2 - 3; // Otras celdas: centrar verticalmente

        doc.text(cell, currentX + 2, textY, {
          width: colWidths[index] - 4,
          align: align as any,
        });
        currentX += colWidths[index];
      });

      currentY += rowHeight;
    });

    return currentY;
  }

  /**
   * Actualiza una orden de compra existente
   * @param id - ID de la orden de compra a actualizar
   * @param updateOrdenCompraDto - Datos para actualizar la orden de compra
   * @param usuarioId - ID del usuario que actualiza
   */
  async update(
    id: number,
    updateOrdenCompraDto: CreateOrdenCompraDto,
    usuarioId: number,
  ) {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Validar que el proveedor existe
      const proveedor = await this.prismaThird.proveedores.findUnique({
        where: { id_proveedor: updateOrdenCompraDto.id_proveedor },
      });

      if (!proveedor) {
        throw new BadRequestException(
          `Proveedor con ID ${updateOrdenCompraDto.id_proveedor} no encontrado`,
        );
      }

      // Validar que el número de orden no existe en otra orden
      const ordenConMismoNumero =
        await this.prismaThird.ordenes_compra.findUnique({
          where: { numero_orden: updateOrdenCompraDto.numero_orden },
        });

      if (ordenConMismoNumero) {
        // Convertir ambos IDs a número para comparación segura
        const idOrdenExistente = Number(ordenConMismoNumero.id_orden_compra);
        const idOrdenActual = Number(id);

        console.log(`🔍 Validación de duplicados:`);
        console.log(`   - Orden existente ID: ${idOrdenExistente}`);
        console.log(`   - Orden actual ID: ${idOrdenActual}`);
        console.log(`   - Número orden: ${updateOrdenCompraDto.numero_orden}`);
        console.log(
          `   - Son la misma orden: ${idOrdenExistente === idOrdenActual}`,
        );

        if (idOrdenExistente !== idOrdenActual) {
          throw new BadRequestException(
            `Ya existe otra orden de compra con el número ${updateOrdenCompraDto.numero_orden}`,
          );
        }
      }

      // Validar que los items existen
      for (const item of updateOrdenCompraDto.items) {
        const itemDB = await this.prismaThird.listado_items_2025.findUnique({
          where: { codigo: item.codigo_item },
        });

        if (!itemDB) {
          throw new BadRequestException(
            `Item con código ${item.codigo_item} no encontrado`,
          );
        }
      }

      // Obtener el tipo de cambio
      const tipoCambio = await this.obtenerTipoCambioSunat();

      // Actualizar la orden de compra con sus detalles en una transacción
      const ordenCompraActualizada = await this.prismaThird.$transaction(
        async (tx) => {
          // Actualizar la orden de compra
          const ordenActualizada = await tx.ordenes_compra.update({
            where: { id_orden_compra: id },
            data: {
              numero_orden: updateOrdenCompraDto.numero_orden,
              id_proveedor: updateOrdenCompraDto.id_proveedor,
              fecha_orden: new Date(updateOrdenCompraDto.fecha_orden),
              anio: new Date(updateOrdenCompraDto.fecha_orden).getUTCFullYear(),
              subtotal: updateOrdenCompraDto.subtotal,
              igv: updateOrdenCompraDto.igv,
              total: updateOrdenCompraDto.total,
              estado: updateOrdenCompraDto.estado as any,
              observaciones: updateOrdenCompraDto.observaciones,
              fecha_registro: new Date(updateOrdenCompraDto.fecha_registro),
              centro_costo_nivel1: updateOrdenCompraDto.centro_costo_nivel1,
              centro_costo_nivel2: updateOrdenCompraDto.centro_costo_nivel2,
              centro_costo_nivel3: updateOrdenCompraDto.centro_costo_nivel3,
              moneda: updateOrdenCompraDto.moneda,
              id_camion: updateOrdenCompraDto.unidad_id,
              editado_por: updateOrdenCompraDto.editado_por ?? null,
              fecha_edicion: updateOrdenCompraDto.editado_por
                ? new Date()
                : undefined,
              retencion: updateOrdenCompraDto.retencion,
              porcentaje_valor_retencion:
                updateOrdenCompraDto.porcentaje_valor_retencion,
              valor_retencion: updateOrdenCompraDto.valor_retencion,
              detraccion: updateOrdenCompraDto.detraccion,
              porcentaje_valor_detraccion:
                updateOrdenCompraDto.porcentaje_valor_detraccion,
              tipo_detraccion: updateOrdenCompraDto.tipo_detraccion,
              valor_detraccion: updateOrdenCompraDto.valor_detraccion,
              almacen_central: updateOrdenCompraDto.almacen_central,
              condicion: updateOrdenCompraDto.condicion,
              has_anticipo: updateOrdenCompraDto.has_anticipo === 1,
              tiene_anticipo: updateOrdenCompraDto.tiene_anticipo,
              tipo_comprobante: updateOrdenCompraDto.tipo_comprobante || 'FACTURA',
              nro_rh: updateOrdenCompraDto.nro_rh,
              tipo_cambio: tipoCambio,
            },
            include: {
              proveedores: true,
            },
          });

          // Eliminar los detalles anteriores
          await tx.detalles_orden_compra.deleteMany({
            where: { id_orden_compra: id },
          });

          // Crear los nuevos detalles
          const detallesCreados = await Promise.all(
            updateOrdenCompraDto.items.map((item) =>
              tx.detalles_orden_compra.create({
                data: {
                  id_orden_compra: ordenActualizada.id_orden_compra,
                  codigo_item: item.codigo_item,
                  descripcion_item: item.descripcion_item,
                  cantidad_solicitada: item.cantidad_solicitada,
                  precio_unitario: item.precio_unitario,
                  subtotal: item.subtotal,
                  centro_costo: item.centro_costo || null,
                  prorrateo: item.prorrateo != null ? item.prorrateo : null,
                  id_camion: item.unidad_id || null,
                },
              }),
            ),
          );

          // Retornar en el mismo formato que findAll
          return {
            ...ordenActualizada,
            nombre_proveedor:
              ordenActualizada.proveedores?.nombre_proveedor || null,
            ruc_proveedor: ordenActualizada.proveedores?.ruc || null,
            items: detallesCreados,
          };
        },
      );

      // Emitir evento WebSocket de actualización
      this.websocketGateway.emitOrdenCompraUpdate();

      // Indexar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      console.log(
        `✅ Orden de compra ${ordenCompraActualizada.numero_orden} actualizada exitosamente`,
      );

      return ordenCompraActualizada;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al actualizar orden de compra:', error);
      throw new BadRequestException(
        `Error al actualizar la orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Elimina una orden de compra y sus detalles
   * @param id - ID de la orden de compra a eliminar
   */
  async remove(id: number): Promise<void> {
    try {
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { deleted_at: new Date() },
      });

      // Si era de una multifactura y queda una sola orden, el grupo se disuelve
      await this.normalizarGrupo(ordenExiste.grupo_id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al hacer soft delete de orden de compra:', error);
      throw new BadRequestException(
        `Error al eliminar orden de compra: ${error.message}`,
      );
    }
  }

  async restore(id: number): Promise<void> {
    try {
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { deleted_at: null },
      });

      // Si quedó sola en su grupo, deja de ser multifactura
      await this.normalizarGrupo(ordenExiste.grupo_id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al restaurar orden de compra:', error);
      throw new BadRequestException(
        `Error al restaurar orden de compra: ${error.message}`,
      );
    }
  }

  async removeDocumento(
    id: number,
    tipo:
      | 'operacion'
      | 'cotizacion'
      | 'factura'
      | 'retencion'
      | 'guia_transportista',
  ): Promise<void> {
    try {
      const orden = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!orden) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      const bajarEstado =
        orden.estado === 'COMPLETADA' ? { estado: 'PENDIENTE' as const } : {};

      if (tipo === 'operacion') {
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: { url: null, ...bajarEstado },
        });
      } else if (tipo === 'cotizacion') {
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: { url_cotizacion: null, ...bajarEstado },
        });
      } else if (tipo === 'factura') {
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: {
            url_factura: null,
            nro_factura: null,
            nro_serie: null,
            ...bajarEstado,
          },
        });
      } else if (tipo === 'retencion') {
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: { url_comprobante_retencion: null, ...bajarEstado },
        });      } else if (tipo === 'guia_transportista') {
        // Documento complementario: no baja el estado de la orden
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: { url_guia_remision_transportista: null },
        });
      }

      this.websocketGateway.emitOrdenCompraUpdate();

      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al eliminar documento de orden de compra:', error);
      throw new BadRequestException(
        `Error al eliminar documento: ${error.message}`,
      );
    }
  }

  async findAllAdmin() {
    try {
      const ordenes = await this.prismaThird.ordenes_compra.findMany({
        orderBy: {
          fecha_registro: 'desc',
        },
        include: {
          proveedores: true,
          detalles_orden_compra: true,
          multifactura_detalle: {
            select: { nro_serie: true, nro_factura: true },
          },
        },
      });

      const camionIds = [
        ...new Set(ordenes.map((o) => o.id_camion).filter(Boolean)),
      ] as number[];
      const camionesMap = new Map<number, any>();
      if (camionIds.length > 0) {
        const camiones = await this.prisma.camiones.findMany({
          where: { id_camion: { in: camionIds } },
          select: {
            id_camion: true,
            placa: true,
            tipo: true,
            nombre_chofer: true,
            apellido_chofer: true,
          },
        });
        camiones.forEach((c) => camionesMap.set(c.id_camion, c));
      }

      const codigosGrupo = await obtenerCodigosGrupos(
        this.prismaThird,
        ordenes.map((o) => o.grupo_id),
      );

      return ordenes.map((orden) => {
        const camion = orden.id_camion
          ? camionesMap.get(orden.id_camion)
          : null;
        return {
          ...orden,
          grupo_codigo: orden.grupo_id
            ? (codigosGrupo.get(orden.grupo_id) ?? null)
            : null,
          fecha_orden: orden.fecha_orden
            ? dayjs.utc(orden.fecha_orden).format('YYYY-MM-DD')
            : null,
          fecha_registro: orden.fecha_registro
            ? dayjs.utc(orden.fecha_registro).format('YYYY-MM-DD')
            : null,
          nombre_proveedor: orden.proveedores?.nombre_proveedor || null,
          ruc_proveedor: orden.proveedores?.ruc || null,
          items: orden.detalles_orden_compra || [],
          unidad_id: orden.id_camion || null,
          placa_unidad: camion?.placa || null,
          tipo_unidad: camion?.tipo || null,
          nombre_chofer: camion?.nombre_chofer || null,
          apellido_chofer: camion?.apellido_chofer || null,
          multifacturas_nros:
            ((orden as any).multifactura_detalle || [])
              .map((m: any) =>
                [m.nro_serie, m.nro_factura].filter(Boolean).join(' - '),
              )
              .filter(Boolean)
              .join(', ') || null,
        };
      });
    } catch (error) {
      console.error('Error obteniendo órdenes de compra (admin):', error);
      throw error;
    }
  }

  /**
   * Aprueba una orden de compra para contabilidad
   * @param id - ID de la orden de compra a aprobar
   */
  async aprobarContabilidad(id: number): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el campo auto_contabilidad a 1 y registrar la fecha
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: {
          auto_contabilidad: true,
          fecha_auto_contabilidad: new Date(),
        },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error(
        'Error al aprobar orden de compra para contabilidad:',
        error,
      );
      throw new BadRequestException(
        `Error al aprobar orden de compra para contabilidad: ${error.message}`,
      );
    }
  }

  /**
   * Verifica si una orden de compra debe cambiar su estado a COMPLETADA
   * Se cambia a COMPLETADA cuando:
   * - Tiene URL de factura (url_factura)
   * - Tiene URL de cotización (url_cotizacion)
   * - Tiene URL de operación (url)
   * - Hay 2 de 3 aprobaciones (auto_administrador, jefe_proyecto, auto_contabilidad)
   * @param id - ID de la orden de compra a verificar
   */
  private async verificarYActualizarEstadoCompletada(
    id: number,
  ): Promise<void> {
    try {
      const orden = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!orden) {
        return;
      }

      // Contar aprobaciones
      const aprobaciones = [
        orden.auto_administrador === true,
        orden.jefe_proyecto === true,
        orden.auto_contabilidad === true,
      ].filter(Boolean).length;

      // Verificar si cumple todas las condiciones para estar COMPLETADA
      if (
        orden.url_factura && // Tiene URL de factura
        orden.url_cotizacion && // Tiene URL de cotización
        orden.url && // Tiene URL de operación
        aprobaciones >= 2 // Al menos 2 de 3 aprobaciones
      ) {
        await this.prismaThird.ordenes_compra.update({
          where: { id_orden_compra: id },
          data: { estado: 'COMPLETADA' },
        });
      }
    } catch (error) {
      console.error(
        'Error al verificar y actualizar estado a COMPLETADA:',
        error,
      );
    }
  }

  /**
   * Migración: Actualiza todas las órdenes PENDIENTES que cumplan las condiciones a COMPLETADA
   * Esta función debe ejecutarse una sola vez después del cambio de lógica (sin anticipo)
   */
  async migrarOrdenesACompletada(): Promise<{
    actualizadas: number;
    detalles: any[];
  }> {
    try {
      // Obtener todas las órdenes en estado PENDIENTE
      const ordenesPendientes = await this.prismaThird.ordenes_compra.findMany({
        where: { estado: 'PENDIENTE' },
      });

      const detalles: any[] = [];
      let actualizadas = 0;

      for (const orden of ordenesPendientes) {
        // Contar aprobaciones
        const aprobaciones = [
          orden.auto_administrador === true,
          orden.jefe_proyecto === true,
          orden.auto_contabilidad === true,
        ].filter(Boolean).length;

        // Verificar si cumple las condiciones para estar COMPLETADA
        const cumpleCondiciones =
          orden.url_factura &&
          orden.url_cotizacion &&
          orden.url &&
          aprobaciones >= 2;

        if (cumpleCondiciones) {
          await this.prismaThird.ordenes_compra.update({
            where: { id_orden_compra: orden.id_orden_compra },
            data: { estado: 'COMPLETADA' },
          });
          actualizadas++;
          detalles.push({
            id: orden.id_orden_compra,
            numero: orden.numero_orden,
            proveedor: orden.id_proveedor,
            aprobaciones,
          });
        }
      }

      // Emitir evento WebSocket
      if (actualizadas > 0) {
        this.websocketGateway.emitOrdenCompraUpdate();
      }

      return { actualizadas, detalles };
    } catch (error) {
      console.error('Error en migración de órdenes de compra:', error);
      throw new BadRequestException(`Error en migración: ${error.message}`);
    }
  }

  /**
   * Aprueba una orden de compra para administración
   * @param id - ID de la orden de compra a aprobar
   */
  async aprobarAdministrador(id: number): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el campo auto_administrador a 1 (true) y registrar la fecha
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: {
          auto_administrador: true,
          fecha_auto_administrador: new Date(),
        },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error(
        'Error al aprobar orden de compra para administración:',
        error,
      );
      throw new BadRequestException(
        `Error al aprobar orden de compra para administración: ${error.message}`,
      );
    }
  }

  /**
   * Marca una orden de compra como aprobada por jefe de proyecto
   * @param id - ID de la orden de compra a aprobar
   */
  async aprobarJefeProyecto(id: number): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el campo jefe_proyecto a 1 (true) y registrar la fecha
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: {
          jefe_proyecto: true,
          fecha_jefe_proyecto: new Date(),
        },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error(
        'Error al aprobar orden de compra para jefe de proyecto:',
        error,
      );
      throw new BadRequestException(
        `Error al aprobar orden de compra para jefe de proyecto: ${error.message}`,
      );
    }
  }

  /**
   * Marca una orden de compra como transferida (Gerencia)
   * @param id - ID de la orden de compra a transferir
   */
  async transferirOrden(id: number): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el campo procede_pago a 'TRANSFERIR' y registrar la fecha
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: {
          procede_pago: 'TRANSFERIR',
          fecha_procede_pago: new Date(),
        },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al transferir orden de compra:', error);
      throw new BadRequestException(
        `Error al transferir orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Marca una orden de compra como pagada
   * @param id - ID de la orden de compra a pagar
   */
  async pagarOrden(id: number): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el campo procede_pago a 'PAGAR'
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { procede_pago: 'PAGAR' },
      });

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al pagar orden de compra:', error);
      throw new BadRequestException(
        `Error al pagar orden de compra: ${error.message}`,
      );
    }
  }

  async actualizarNumeroFactura(id: number, nroFactura: string): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el número de factura
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { nro_factura: nroFactura },
      });

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al actualizar número de factura:', error);
      throw new BadRequestException(
        `Error al actualizar número de factura: ${error.message}`,
      );
    }
  }

  // Guarda la firma que se imprime en "Genera orden" (null = sin firma)
  async actualizarFirma(id: number, firma: string | null): Promise<void> {
    if (firma !== null && !['vladimir', 'raul'].includes(firma)) {
      throw new BadRequestException('Firma no válida');
    }
    const existe = await this.prismaThird.ordenes_compra.findUnique({
      where: { id_orden_compra: id },
    });
    if (!existe) {
      throw new BadRequestException(`Orden de compra con ID ${id} no encontrada`);
    }
    await this.prismaThird.ordenes_compra.update({
      where: { id_orden_compra: id },
      data: { firma_genera: firma },
    });
    this.websocketGateway.emitOrdenCompraUpdate();
  }

  async actualizarNumeroRH(id: number, nroRH: string): Promise<void> {
    try {
      // Verificar que la orden existe
      const ordenExiste = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
      });

      if (!ordenExiste) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      // Actualizar el número de RH
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { nro_rh: nroRH },
      });

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al actualizar número de RH:', error);
      throw new BadRequestException(
        `Error al actualizar número de RH: ${error.message}`,
      );
    }
  }

  /**
   * Obtiene los datos de una orden de compra (numero_orden y fecha_registro)
   * @param id - ID de la orden de compra
   * @returns Datos de la orden (numero_orden, fecha_registro)
   */
  async getOrdenData(id: number): Promise<{
    numero_orden: string;
    fecha_registro: Date;
  }> {
    try {
      const orden = await this.prismaThird.ordenes_compra.findUnique({
        where: { id_orden_compra: id },
        select: {
          numero_orden: true,
          fecha_registro: true,
        },
      });

      if (!orden) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no encontrada`,
        );
      }

      if (!orden.fecha_registro) {
        throw new BadRequestException(
          `Orden de compra con ID ${id} no tiene fecha de registro`,
        );
      }

      return {
        numero_orden: orden.numero_orden,
        fecha_registro: orden.fecha_registro,
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      console.error('Error al obtener datos de la orden de compra:', error);
      throw new BadRequestException(
        `Error al obtener datos de la orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Actualiza la URL del archivo de una orden de compra
   * @param id - ID de la orden de compra
   * @param fileUrl - URL del archivo en Dropbox
   */
  async updateFileUrl(id: number, fileUrl: string): Promise<void> {
    try {
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { url: fileUrl },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      console.error('Error al actualizar URL de la orden de compra:', error);
      throw new BadRequestException(
        `Error al actualizar URL de la orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Actualiza la URL de cotización de una orden de compra
   * @param id - ID de la orden de compra
   * @param cotizacionUrl - URL de la cotización en Dropbox
   */
  async updateCotizacionUrl(id: number, cotizacionUrl: string): Promise<void> {
    try {
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { url_cotizacion: cotizacionUrl },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      console.error(
        'Error al actualizar URL de cotización de la orden de compra:',
        error,
      );
      throw new BadRequestException(
        `Error al actualizar URL de cotización de la orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Actualiza la URL de la guía de remisión transportistas de una orden de compra.
   * No afecta el estado COMPLETADA: es un documento complementario.
   * @param id - ID de la orden de compra
   * @param url - URL del archivo en Dropbox
   */
  async updateGuiaRemisionTransportistaUrl(
    id: number,
    url: string,
  ): Promise<void> {
    try {
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { url_guia_remision_transportista: url },
      });

      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      console.error(
        'Error al actualizar URL de guía de remisión transportistas:',
        error,
      );
      throw new BadRequestException(
        `Error al actualizar URL de guía de remisión transportistas: ${error.message}`,
      );
    }
  }

  /**
   * Actualiza la URL de factura de una orden de compra
   * @param id - ID de la orden de compra
   * @param facturaUrl - URL de la factura en Dropbox
   */
  async updateFacturaUrl(id: number, facturaUrl: string): Promise<void> {
    try {
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: { url_factura: facturaUrl },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      console.error(
        'Error al actualizar URL de factura de la orden de compra:',
        error,
      );
      throw new BadRequestException(
        `Error al actualizar URL de factura de la orden de compra: ${error.message}`,
      );
    }
  }

  /**
   * Actualiza la URL de comprobante de retención y el número de serie de una orden de compra
   * @param id - ID de la orden de compra
   * @param comprobanteRetencionUrl - URL del comprobante de retención en Dropbox
   * @param nroSerie - Número de serie del comprobante
   */
  async updateComprobanteRetencionUrl(
    id: number,
    comprobanteRetencionUrl: string,
    nroSerie: string,
  ): Promise<void> {
    try {
      await this.prismaThird.ordenes_compra.update({
        where: { id_orden_compra: id },
        data: {
          url_comprobante_retencion: comprobanteRetencionUrl,
          nro_serie: nroSerie,
        },
      });

      // Verificar si debe cambiar a COMPLETADA
      await this.verificarYActualizarEstadoCompletada(id);

      // Actualizar en Elasticsearch (fire-and-forget)
      if (this.searchService) {
        this.searchService.reindexOne('ordenes_compra', id);
      }

      // Emitir evento WebSocket para actualizar los clientes en tiempo real
      this.websocketGateway.emitOrdenCompraUpdate();
    } catch (error) {
      console.error(
        'Error al actualizar URL de comprobante de retención de la orden de compra:',
        error,
      );
      throw new BadRequestException(
        `Error al actualizar URL de comprobante de retención de la orden de compra: ${error.message}`,
      );
    }
  }

  // ─── MULTIFACTURAS ────────────────────────────────────────────────────────

  async getMultifacturaDetalle(detalleId: number) {
    return this.prismaThird.multifactura_detalle.findUnique({
      where: { id_detalle: detalleId },
      select: { url_factura: true, url_guia: true },
    });
  }

  async getMultifacturas(ordenId: number) {
    return this.prismaThird.multifactura_detalle.findMany({
      where: { id_orden_compra: ordenId },
      orderBy: { id_detalle: 'asc' },
    });
  }

  async saveMultifacturas(
    ordenId: number,
    rows: {
      id_detalle?: number;
      nro_serie?: string;
      nro_factura?: string;
      galones?: string;
      proyecto?: string;
    }[],
  ) {
    // Eliminar los que ya no están en la lista
    const existingIds = rows
      .filter((r) => r.id_detalle)
      .map((r) => r.id_detalle as number);

    await this.prismaThird.multifactura_detalle.deleteMany({
      where: {
        id_orden_compra: ordenId,
        id_detalle: { notIn: existingIds.length > 0 ? existingIds : [0] },
      },
    });

    // Upsert cada fila
    const results = await Promise.all(
      rows.map((row) => {
        if (row.id_detalle) {
          return this.prismaThird.multifactura_detalle.update({
            where: { id_detalle: row.id_detalle },
            data: {
              nro_serie: row.nro_serie || null,
              nro_factura: row.nro_factura || null,
              galones: row.galones || null,
              proyecto: row.proyecto || null,
            },
          });
        }
        return this.prismaThird.multifactura_detalle.create({
          data: {
            id_orden_compra: ordenId,
            nro_serie: row.nro_serie || null,
            nro_factura: row.nro_factura || null,
            galones: row.galones || null,
            proyecto: row.proyecto || null,
          },
        });
      }),
    );

    this.websocketGateway.emitOrdenCompraUpdate();
    return results;
  }

  async updateMultifacturaFileUrl(
    detalleId: number,
    tipo: 'factura' | 'guia',
    url: string,
  ) {
    const detalle = await this.prismaThird.multifactura_detalle.update({
      where: { id_detalle: detalleId },
      data: tipo === 'factura' ? { url_factura: url } : { url_guia: url },
    });
    this.websocketGateway.emitOrdenCompraUpdate();
    return detalle;
  }

  async saveBackendLogs(id: number, logs: string): Promise<void> {
    await this.prismaThird.ordenes_compra.update({
      where: { id_orden_compra: id },
      data: { backend_logs: logs },
    });
  }
}
