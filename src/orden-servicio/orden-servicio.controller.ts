import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Res,
  HttpCode,
  HttpStatus,
  Request,
  UsePipes,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { OrdenServicioService } from './orden-servicio.service';
import {
  CreateOrdenServicioDto,
  CreateOrdenServicioSchema,
  CreateBatchOrdenServicioDto,
  CreateBatchOrdenServicioSchema,
  AgruparOrdenesDto,
  AgruparOrdenesSchema,
  AgregarOrdenNuevaDto,
  AgregarOrdenNuevaSchema,
} from './dto/create-orden-servicio.dto';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import { DropboxService } from '../dropbox/dropbox.service';
import { BackendLogsInterceptor } from '../common/interceptors/backend-logs.interceptor';

@Controller('ordenes-servicio')
@UseInterceptors(BackendLogsInterceptor)
export class OrdenServicioController {
  constructor(
    private readonly ordenServicioService: OrdenServicioService,
    private readonly dropboxService: DropboxService,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async findAll() {
    try {
      const ordenes = await this.ordenServicioService.findAll();
      return ordenes;
    } catch (error) {
      console.error('Error obteniendo órdenes de servicio:', error);
      throw error;
    }
  }

  @Get('siguiente-numero')
  @HttpCode(HttpStatus.OK)
  async obtenerSiguienteNumero() {
    try {
      const resultado =
        await this.ordenServicioService.obtenerSiguienteNumeroOrden();
      return resultado;
    } catch (error) {
      console.error('Error obteniendo siguiente número de orden:', error);
      throw error;
    }
  }

  @Get('admin')
  @HttpCode(HttpStatus.OK)
  async findAllAdmin() {
    try {
      const ordenes = await this.ordenServicioService.findAllAdmin();
      return ordenes;
    } catch (error) {
      console.error('Error obteniendo órdenes de servicio (admin):', error);
      throw error;
    }
  }

  @Get('tipo-cambio')
  @HttpCode(HttpStatus.OK)
  async obtenerTipoCambio() {
    try {
      const tipoCambio =
        await this.ordenServicioService.obtenerTipoCambioSunat();
      return {
        success: true,
        tipo_cambio: tipoCambio,
        fecha: new Date().toISOString().split('T')[0],
      };
    } catch (error) {
      console.error('Error obteniendo tipo de cambio:', error);
      throw error;
    }
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body(new ZodValidationPipe(CreateOrdenServicioSchema))
    createOrdenServicioDto: CreateOrdenServicioDto,
    @Request() req: any,
  ) {
    try {
      const usuarioId =
        createOrdenServicioDto.registrado_por || req.user?.id || 1;

      const result = await this.ordenServicioService.create(
        createOrdenServicioDto,
        usuarioId,
      );

      return result;
    } catch (error) {
      console.error('Error creando orden de servicio:', error);
      throw error;
    }
  }

  @Post('batch')
  @HttpCode(HttpStatus.CREATED)
  async createBatch(
    @Body(new ZodValidationPipe(CreateBatchOrdenServicioSchema))
    batchDto: CreateBatchOrdenServicioDto,
    @Request() req: any,
  ) {
    const usuarioId =
      batchDto.ordenes[0]?.registrado_por || req.user?.id || 1;
    return this.ordenServicioService.createBatch(batchDto, usuarioId);
  }

  @Post('agrupar')
  @HttpCode(HttpStatus.OK)
  async agrupar(
    @Body(new ZodValidationPipe(AgruparOrdenesSchema)) dto: AgruparOrdenesDto,
  ) {
    return this.ordenServicioService.agrupar(dto);
  }

  @Post(':id/desagrupar')
  @HttpCode(HttpStatus.OK)
  async desagrupar(@Param('id') id: string) {
    return this.ordenServicioService.desagrupar(+id);
  }

  @Post(':id/agregar-orden')
  @HttpCode(HttpStatus.CREATED)
  async agregarOrdenNueva(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(AgregarOrdenNuevaSchema))
    dto: AgregarOrdenNuevaDto,
    @Request() req: any,
  ) {
    const usuarioId = dto.orden.registrado_por || req.user?.id || 1;
    return this.ordenServicioService.agregarOrdenNueva(+id, dto, usuarioId);
  }

  @Post(':id/propagar-cotizacion')
  @HttpCode(HttpStatus.OK)
  async propagarCotizacion(@Param('id') id: string) {
    return this.ordenServicioService.propagarCotizacionAGrupo(+id);
  }

  @Put(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(CreateOrdenServicioSchema))
    updateOrdenServicioDto: CreateOrdenServicioDto,
    @Request() req: any,
  ) {
    try {
      const usuarioId =
        updateOrdenServicioDto.registrado_por || req.user?.id || 1;

      const result = await this.ordenServicioService.update(
        +id,
        updateOrdenServicioDto,
        usuarioId,
      );

      return result;
    } catch (error) {
      console.error('Error actualizando orden de servicio:', error);
      throw error;
    }
  }

  @Get('pdf/:id')
  async generatePdf(
    @Param('id') id: string,
    @Query('firma') firma: string,
    @Res() res: Response,
  ) {
    try {
      const mockData = await this.ordenServicioService.getMockData(id);
      const pdfBuffer = await this.ordenServicioService.generatePDF(
        mockData,
        firma,
      );

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `inline; filename=orden-servicio-${id}.pdf`,
      );
      res.send(pdfBuffer);
    } catch (error) {
      console.error('Error generando PDF de orden de servicio:', error);
      res.status(500).json({
        message: 'Error generando PDF',
        error: error.message,
      });
    }
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async remove(@Param('id') id: string) {
    try {
      await this.ordenServicioService.remove(+id);
      return {
        success: true,
        message: 'Orden de servicio eliminada exitosamente',
      };
    } catch (error) {
      console.error('Error eliminando orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/restore')
  @HttpCode(HttpStatus.OK)
  async restore(@Param('id') id: string) {
    try {
      await this.ordenServicioService.restore(+id);
      return {
        success: true,
        message: 'Orden de servicio restaurada exitosamente',
      };
    } catch (error) {
      console.error('Error restaurando orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/remove-operacion')
  @HttpCode(HttpStatus.OK)
  async removeOperacion(@Param('id') id: string) {
    try {
      await this.ordenServicioService.removeDocumento(+id, 'operacion');
      return { success: true, message: 'Operación eliminada exitosamente' };
    } catch (error) {
      console.error('Error eliminando operación de orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/remove-cotizacion')
  @HttpCode(HttpStatus.OK)
  async removeCotizacion(@Param('id') id: string) {
    try {
      await this.ordenServicioService.removeDocumento(+id, 'cotizacion');
      return { success: true, message: 'Cotización eliminada exitosamente' };
    } catch (error) {
      console.error('Error eliminando cotización de orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/remove-factura')
  @HttpCode(HttpStatus.OK)
  async removeFactura(@Param('id') id: string) {
    try {
      await this.ordenServicioService.removeDocumento(+id, 'factura');
      return { success: true, message: 'Factura eliminada exitosamente' };
    } catch (error) {
      console.error('Error eliminando factura de orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/remove-retencion')
  @HttpCode(HttpStatus.OK)
  async removeRetencion(@Param('id') id: string) {
    try {
      await this.ordenServicioService.removeDocumento(+id, 'retencion');
      return { success: true, message: 'Comprobante de retención eliminado exitosamente' };
    } catch (error) {
      console.error('Error eliminando comprobante de retención de orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/backend-logs')
  @HttpCode(HttpStatus.OK)
  async saveBackendLogs(@Param('id') id: string, @Body('logs') logs: string) {
    await this.ordenServicioService.saveBackendLogs(+id, logs);
    return { success: true };
  }

  @Patch(':id/aprobar-contabilidad')
  @HttpCode(HttpStatus.OK)
  async aprobarContabilidad(@Param('id') id: string) {
    try {
      await this.ordenServicioService.aprobarContabilidad(+id);
      return {
        success: true,
        message: 'Orden de servicio aprobada para contabilidad exitosamente',
      };
    } catch (error) {
      console.error(
        'Error aprobando orden de servicio para contabilidad:',
        error,
      );
      throw error;
    }
  }

  @Patch(':id/aprobar-administrador')
  @HttpCode(HttpStatus.OK)
  async aprobarAdministrador(@Param('id') id: string) {
    try {
      await this.ordenServicioService.aprobarAdministrador(+id);
      return {
        success: true,
        message: 'Orden de servicio aprobada para administración exitosamente',
      };
    } catch (error) {
      console.error(
        'Error aprobando orden de servicio para administración:',
        error,
      );
      throw error;
    }
  }

  @Patch(':id/aprobar-jefe-proyecto')
  @HttpCode(HttpStatus.OK)
  async aprobarJefeProyecto(@Param('id') id: string) {
    try {
      await this.ordenServicioService.aprobarJefeProyecto(+id);
      return {
        success: true,
        message: 'Orden de servicio aprobada por jefe de proyecto exitosamente',
      };
    } catch (error) {
      console.error(
        'Error aprobando orden de servicio para jefe de proyecto:',
        error,
      );
      throw error;
    }
  }

  @Patch(':id/transferir')
  @HttpCode(HttpStatus.OK)
  async transferirOrden(@Param('id') id: string) {
    try {
      await this.ordenServicioService.transferirOrden(+id);
      return {
        success: true,
        message: 'Orden de servicio transferida exitosamente',
      };
    } catch (error) {
      console.error('Error al transferir orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/pagar')
  @HttpCode(HttpStatus.OK)
  async pagarOrden(@Param('id') id: string) {
    try {
      await this.ordenServicioService.pagarOrden(+id);
      return {
        success: true,
        message: 'Orden de servicio pagada exitosamente',
      };
    } catch (error) {
      console.error('Error al pagar orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/numero-factura')
  @HttpCode(HttpStatus.OK)
  async actualizarNumeroFactura(
    @Param('id') id: string,
    @Body() body: { nro_factura: string },
  ) {
    try {
      await this.ordenServicioService.actualizarNumeroFactura(
        +id,
        body.nro_factura,
      );
      return {
        success: true,
        message: 'Número de factura actualizado exitosamente',
      };
    } catch (error) {
      console.error('Error al actualizar número de factura:', error);
      throw error;
    }
  }

  @Patch(':id/firma')
  @HttpCode(HttpStatus.OK)
  async actualizarFirma(
    @Param('id') id: string,
    @Body() body: { firma: string | null },
  ) {
    await this.ordenServicioService.actualizarFirma(
      +id,
      body.firma && body.firma !== 'sin' ? body.firma : null,
    );
    return { success: true, message: 'Firma actualizada exitosamente' };
  }

  @Patch(':id/numero-rh')
  @HttpCode(HttpStatus.OK)
  async actualizarNumeroRH(
    @Param('id') id: string,
    @Body() body: { nro_rh: string },
  ) {
    try {
      await this.ordenServicioService.actualizarNumeroRH(+id, body.nro_rh);
      return {
        success: true,
        message: 'Número de RH actualizado exitosamente',
      };
    } catch (error) {
      console.error('Error al actualizar número de RH:', error);
      throw error;
    }
  }

  @Post('migrar-estados')
  @HttpCode(HttpStatus.OK)
  async migrarEstados() {
    try {
      const resultado =
        await this.ordenServicioService.migrarOrdenesACompletada();
      return {
        success: true,
        message: `Migración completada. ${resultado.actualizadas} órdenes actualizadas a COMPLETADA`,
        ...resultado,
      };
    } catch (error) {
      console.error('Error al migrar estados de órdenes de servicio:', error);
      throw error;
    }
  }

  @Post(':id/upload')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadFile(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    let uploadedFilePath: string | null = null;

    try {
      console.log(
        `📤 Iniciando subida de archivo para orden de servicio ID: ${id}`,
      );

      // Validar que se haya subido un archivo
      if (!file) {
        throw new BadRequestException('No se ha proporcionado ningún archivo');
      }

      // Validar tipo de archivo (PDF)
      const allowedMimeTypes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];

      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          'Tipo de archivo no permitido. Solo se aceptan PDF, Word, Excel e imágenes',
        );
      }

      console.log(
        `📋 Archivo recibido: ${file.originalname} (${(file.size / 1024 / 1024).toFixed(2)} MB)`,
      );

      // Validar tamaño máximo (30 MB) ANTES de cualquier procesamiento
      const maxSize = 30 * 1024 * 1024; // 30 MB en bytes
      const fileSizeMB = (file.size / 1024 / 1024).toFixed(2);

      if (file.size > maxSize) {
        console.error(
          `❌ Archivo demasiado grande: ${fileSizeMB} MB (máximo: 30 MB)`,
        );
        throw new BadRequestException(
          `El archivo es demasiado grande. Tamaño actual: ${fileSizeMB} MB. Tamaño máximo permitido: 30 MB. ` +
            `Por favor, comprime el archivo antes de subirlo.`,
        );
      }

      console.log(`✅ Tamaño del archivo validado: ${fileSizeMB} MB / 30 MB`);

      // Obtener datos de la orden de servicio
      console.log(`🔍 Obteniendo datos de la orden de servicio ID: ${id}`);
      const ordenData = await this.ordenServicioService.getOrdenData(+id);
      console.log(`✅ Orden encontrada: ${ordenData.numero_orden}`);

      // Subir archivo a Dropbox usando el número de orden y fecha de registro
      console.log(`☁️ Subiendo archivo a Dropbox...`);
      const result = await this.dropboxService.uploadOrdenFile(
        file.buffer,
        ordenData.numero_orden,
        ordenData.fecha_registro,
        'ordenes-servicio',
        file.originalname,
      );

      uploadedFilePath = result.filePath;
      console.log(`✅ Archivo subido exitosamente a: ${result.filePath}`);

      // Guardar la URL del archivo en la base de datos
      console.log(`💾 Guardando URL en base de datos...`);
      try {
        await this.ordenServicioService.updateFileUrl(+id, result.fileUrl);
        console.log(`✅ URL guardada exitosamente en la base de datos`);
      } catch (dbError) {
        console.error('❌ Error al guardar URL en base de datos:', dbError);

        // ROLLBACK: Eliminar el archivo de Dropbox si falla guardar en BD
        console.log(`🔄 Iniciando rollback: eliminando archivo de Dropbox...`);
        try {
          await this.dropboxService.deleteFile(uploadedFilePath);
          console.log(`✅ Rollback completado: archivo eliminado de Dropbox`);
        } catch (rollbackError) {
          console.error(
            '❌ Error durante rollback al eliminar archivo:',
            rollbackError,
          );
          throw new BadRequestException(
            'Error crítico: El archivo se subió a Dropbox pero no se pudo guardar en la base de datos, ' +
              'y tampoco se pudo eliminar de Dropbox. Contacte al administrador. ' +
              'Ruta del archivo: ' +
              uploadedFilePath,
          );
        }

        throw new BadRequestException(
          'El archivo se subió a Dropbox pero no se pudo guardar la URL en la base de datos. ' +
            'El archivo fue eliminado automáticamente. Por favor, intente nuevamente.',
        );
      }

      console.log(`🎉 Proceso completado exitosamente`);

      return {
        ...result,
        message: `Archivo subido exitosamente como: ${result.fileName || 'archivo'}`,
      };
    } catch (error) {
      console.error('❌ Error al subir archivo para orden de servicio:', error);
      throw error;
    }
  }

  @Post(':id/upload-cotizacion')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadCotizacion(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    let uploadedFilePath: string | null = null;

    try {
      console.log(
        `📤 Iniciando subida de cotización para orden de servicio ID: ${id}`,
      );

      // Validar que se haya subido un archivo
      if (!file) {
        throw new BadRequestException('No se ha proporcionado ningún archivo');
      }

      // Validar tipo de archivo (PDF)
      const allowedMimeTypes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];

      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          'Tipo de archivo no permitido. Solo se aceptan PDF, Word, Excel e imágenes',
        );
      }

      console.log(
        `📋 Archivo recibido: ${file.originalname} (${(file.size / 1024 / 1024).toFixed(2)} MB)`,
      );

      // Validar tamaño máximo (30 MB) ANTES de cualquier procesamiento
      const maxSize = 30 * 1024 * 1024; // 30 MB en bytes
      const fileSizeMB = (file.size / 1024 / 1024).toFixed(2);

      if (file.size > maxSize) {
        console.error(
          `❌ Archivo demasiado grande: ${fileSizeMB} MB (máximo: 30 MB)`,
        );
        throw new BadRequestException(
          `El archivo es demasiado grande. Tamaño actual: ${fileSizeMB} MB. Tamaño máximo permitido: 30 MB. ` +
            `Por favor, comprime el archivo antes de subirlo.`,
        );
      }

      console.log(`✅ Tamaño del archivo validado: ${fileSizeMB} MB / 30 MB`);

      // Obtener datos de la orden de servicio
      console.log(`🔍 Obteniendo datos de la orden de servicio ID: ${id}`);
      const ordenData = await this.ordenServicioService.getOrdenData(+id);
      console.log(`✅ Orden encontrada: ${ordenData.numero_orden}`);

      // Subir archivo a Dropbox usando el número de orden y fecha de registro con sufijo "-cotizacion"
      console.log(`☁️ Subiendo cotización a Dropbox...`);
      const result = await this.dropboxService.uploadOrdenFile(
        file.buffer,
        `${ordenData.numero_orden}-cotizacion`,
        ordenData.fecha_registro,
        'ordenes-servicio',
        file.originalname,
      );

      uploadedFilePath = result.filePath;
      console.log(`✅ Cotización subida exitosamente a: ${result.filePath}`);

      // Guardar la URL de la cotización en la base de datos
      console.log(`💾 Guardando URL de cotización en base de datos...`);
      try {
        await this.ordenServicioService.updateCotizacionUrl(
          +id,
          result.fileUrl,
        );
        console.log(
          `✅ URL de cotización guardada exitosamente en la base de datos`,
        );
      } catch (dbError) {
        console.error(
          '❌ Error al guardar URL de cotización en base de datos:',
          dbError,
        );

        // ROLLBACK: Eliminar el archivo de Dropbox si falla guardar en BD
        console.log(
          `🔄 Iniciando rollback: eliminando cotización de Dropbox...`,
        );
        try {
          await this.dropboxService.deleteFile(uploadedFilePath);
          console.log(
            `✅ Rollback completado: cotización eliminada de Dropbox`,
          );
        } catch (rollbackError) {
          console.error(
            '❌ Error durante rollback al eliminar cotización:',
            rollbackError,
          );
          throw new BadRequestException(
            'Error crítico: La cotización se subió a Dropbox pero no se pudo guardar en la base de datos, ' +
              'y tampoco se pudo eliminar de Dropbox. Contacte al administrador. ' +
              'Ruta del archivo: ' +
              uploadedFilePath,
          );
        }

        throw new BadRequestException(
          'La cotización se subió a Dropbox pero no se pudo guardar la URL en la base de datos. ' +
            'El archivo fue eliminado automáticamente. Por favor, intente nuevamente.',
        );
      }

      console.log(`🎉 Cotización procesada exitosamente`);

      return {
        ...result,
        message: `Cotización subida exitosamente como: ${result.fileName || 'archivo'}`,
      };
    } catch (error) {
      console.error(
        '❌ Error al subir cotización para orden de servicio:',
        error,
      );
      throw error;
    }
  }

  @Post(':id/upload-factura')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadFactura(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    let uploadedFilePath: string | null = null;

    try {
      console.log(
        `📤 Iniciando subida de factura para orden de servicio ID: ${id}`,
      );

      // Validar que se haya subido un archivo
      if (!file) {
        throw new BadRequestException('No se ha proporcionado ningún archivo');
      }

      // Validar tipo de archivo (PDF)
      const allowedMimeTypes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];

      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          'Tipo de archivo no permitido. Solo se aceptan PDF, Word, Excel e imágenes',
        );
      }

      console.log(
        `📋 Archivo recibido: ${file.originalname} (${(file.size / 1024 / 1024).toFixed(2)} MB)`,
      );

      // Validar tamaño máximo (30 MB) ANTES de cualquier procesamiento
      const maxSize = 30 * 1024 * 1024; // 30 MB en bytes
      const fileSizeMB = (file.size / 1024 / 1024).toFixed(2);

      if (file.size > maxSize) {
        console.error(
          `❌ Archivo demasiado grande: ${fileSizeMB} MB (máximo: 30 MB)`,
        );
        throw new BadRequestException(
          `El archivo es demasiado grande. Tamaño actual: ${fileSizeMB} MB. Tamaño máximo permitido: 30 MB. ` +
            `Por favor, comprime el archivo antes de subirlo.`,
        );
      }

      console.log(`✅ Tamaño del archivo validado: ${fileSizeMB} MB / 30 MB`);

      // Obtener datos de la orden de servicio
      console.log(`🔍 Obteniendo datos de la orden de servicio ID: ${id}`);
      const ordenData = await this.ordenServicioService.getOrdenData(+id);
      console.log(`✅ Orden encontrada: ${ordenData.numero_orden}`);

      // Subir archivo a Dropbox usando el número de orden y fecha de registro con sufijo "-factura"
      console.log(`☁️ Subiendo factura a Dropbox...`);
      const result = await this.dropboxService.uploadOrdenFile(
        file.buffer,
        `${ordenData.numero_orden}-factura`,
        ordenData.fecha_registro,
        'ordenes-servicio',
        file.originalname,
      );

      uploadedFilePath = result.filePath;
      console.log(`✅ Factura subida exitosamente a: ${result.filePath}`);

      // Guardar la URL de la factura en la base de datos
      console.log(`💾 Guardando URL de factura en base de datos...`);
      try {
        await this.ordenServicioService.updateFacturaUrl(+id, result.fileUrl);
        console.log(
          `✅ URL de factura guardada exitosamente en la base de datos`,
        );
      } catch (dbError) {
        console.error(
          '❌ Error al guardar URL de factura en base de datos:',
          dbError,
        );

        // ROLLBACK: Eliminar el archivo de Dropbox si falla guardar en BD
        console.log(`🔄 Iniciando rollback: eliminando factura de Dropbox...`);
        try {
          await this.dropboxService.deleteFile(uploadedFilePath);
          console.log(`✅ Rollback completado: factura eliminada de Dropbox`);
        } catch (rollbackError) {
          console.error(
            '❌ Error durante rollback al eliminar factura:',
            rollbackError,
          );
          throw new BadRequestException(
            'Error crítico: La factura se subió a Dropbox pero no se pudo guardar en la base de datos, ' +
              'y tampoco se pudo eliminar de Dropbox. Contacte al administrador. ' +
              'Ruta del archivo: ' +
              uploadedFilePath,
          );
        }

        throw new BadRequestException(
          'La factura se subió a Dropbox pero no se pudo guardar la URL en la base de datos. ' +
            'El archivo fue eliminado automáticamente. Por favor, intente nuevamente.',
        );
      }

      console.log(`🎉 Factura procesada exitosamente`);

      return {
        ...result,
        message: `Factura subida exitosamente como: ${result.fileName || 'archivo'}`,
      };
    } catch (error) {
      console.error('❌ Error al subir factura para orden de servicio:', error);
      throw error;
    }
  }

  @Patch(':id/remove-guia-remision-transportista')
  @HttpCode(HttpStatus.OK)
  async removeGuiaRemisionTransportista(@Param('id') id: string) {
    try {
      await this.ordenServicioService.removeDocumento(+id, 'guia_transportista');
      return {
        success: true,
        message: 'Guía de remisión transportistas eliminada exitosamente',
      };
    } catch (error) {
      console.error(
        'Error eliminando guía de remisión transportistas de orden de servicio:',
        error,
      );
      throw error;
    }
  }

  @Post(':id/upload-guia-remision-transportista')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadGuiaRemisionTransportista(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    let uploadedFilePath: string | null = null;

    try {
      if (!file) {
        throw new BadRequestException('No se ha proporcionado ningún archivo');
      }

      const allowedMimeTypes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];
      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          'Tipo de archivo no permitido. Solo se aceptan PDF, Word, Excel e imágenes',
        );
      }

      const maxSize = 30 * 1024 * 1024;
      if (file.size > maxSize) {
        const fileSizeMB = (file.size / 1024 / 1024).toFixed(2);
        throw new BadRequestException(
          `El archivo es demasiado grande. Tamaño actual: ${fileSizeMB} MB. Tamaño máximo permitido: 30 MB. ` +
            `Por favor, comprime el archivo antes de subirlo.`,
        );
      }

      const ordenData = await this.ordenServicioService.getOrdenData(+id);

      // Nomenclatura: {numero_orden}-guia-remision-transportistas (+ sufijo numérico si se repite)
      const result = await this.dropboxService.uploadOrdenFile(
        file.buffer,
        `${ordenData.numero_orden}-guia-remision-transportistas`,
        ordenData.fecha_registro,
        'ordenes-servicio',
        file.originalname,
      );
      uploadedFilePath = result.filePath;

      try {
        await this.ordenServicioService.updateGuiaRemisionTransportistaUrl(
          +id,
          result.fileUrl,
        );
      } catch (dbError) {
        // ROLLBACK: eliminar el archivo de Dropbox si falla guardar en BD
        try {
          await this.dropboxService.deleteFile(uploadedFilePath);
        } catch (rollbackError) {
          console.error(
            '❌ Error durante rollback al eliminar guía de remisión transportistas:',
            rollbackError,
          );
          throw new BadRequestException(
            'Error crítico: La guía se subió a Dropbox pero no se pudo guardar en la base de datos, ' +
              'y tampoco se pudo eliminar de Dropbox. Contacte al administrador. ' +
              'Ruta del archivo: ' +
              uploadedFilePath,
          );
        }
        throw new BadRequestException(
          'La guía se subió a Dropbox pero no se pudo guardar la URL en la base de datos. ' +
            'El archivo fue eliminado automáticamente. Por favor, intente nuevamente.',
        );
      }

      return {
        ...result,
        message: `Guía de remisión transportistas subida exitosamente como: ${result.fileName || 'archivo'}`,
      };
    } catch (error) {
      console.error(
        'Error al subir guía de remisión transportistas (orden de servicio):',
        error,
      );
      throw error;
    }
  }

  @Post(':id/upload-comprobante-retencion')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadComprobanteRetencion(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('nro_serie') nroSerie: string,
  ) {
    let uploadedFilePath: string | null = null;

    try {
      console.log(
        `📤 Iniciando subida de comprobante de retención para orden de servicio ID: ${id}`,
      );

      // Validar que se haya subido un archivo
      if (!file) {
        throw new BadRequestException('No se ha proporcionado ningún archivo');
      }

      // Validar que se haya proporcionado el número de serie
      if (!nroSerie || nroSerie.trim() === '') {
        throw new BadRequestException('El número de serie es requerido');
      }

      // Validar tipo de archivo (PDF e imágenes)
      const allowedMimeTypes = [
        'application/pdf',
        'image/jpeg',
        'image/jpg',
        'image/png',
      ];

      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          'Tipo de archivo no permitido. Solo se aceptan PDF e imágenes (JPG, PNG)',
        );
      }

      console.log(
        `📋 Archivo recibido: ${file.originalname} (${(file.size / 1024 / 1024).toFixed(2)} MB)`,
      );
      console.log(`🔢 Número de serie: ${nroSerie}`);

      // Validar tamaño máximo (30 MB)
      const maxSize = 30 * 1024 * 1024;
      const fileSizeMB = (file.size / 1024 / 1024).toFixed(2);

      if (file.size > maxSize) {
        console.error(
          `❌ Archivo demasiado grande: ${fileSizeMB} MB (máximo: 30 MB)`,
        );
        throw new BadRequestException(
          `El archivo es demasiado grande. Tamaño actual: ${fileSizeMB} MB. Tamaño máximo permitido: 30 MB. ` +
            `Por favor, comprime el archivo antes de subirlo.`,
        );
      }

      console.log(`✅ Tamaño del archivo validado: ${fileSizeMB} MB / 30 MB`);

      // Obtener datos de la orden de servicio
      console.log(`🔍 Obteniendo datos de la orden de servicio ID: ${id}`);
      const ordenData = await this.ordenServicioService.getOrdenData(+id);
      console.log(`✅ Orden encontrada: ${ordenData.numero_orden}`);

      // Subir archivo a Dropbox usando el número de orden y fecha de registro con sufijo "-comprobante-retencion"
      console.log(`☁️ Subiendo comprobante de retención a Dropbox...`);
      const result = await this.dropboxService.uploadOrdenFile(
        file.buffer,
        `${ordenData.numero_orden}-comprobante-retencion`,
        ordenData.fecha_registro,
        'ordenes-servicio',
        file.originalname,
      );

      uploadedFilePath = result.filePath;
      console.log(
        `✅ Comprobante de retención subido exitosamente a: ${result.filePath}`,
      );

      // Guardar la URL del comprobante y el número de serie en la base de datos
      console.log(
        `💾 Guardando URL de comprobante de retención y número de serie en base de datos...`,
      );
      try {
        await this.ordenServicioService.updateComprobanteRetencionUrl(
          +id,
          result.fileUrl,
          nroSerie.trim(),
        );
        console.log(
          `✅ URL de comprobante de retención y número de serie guardados exitosamente en la base de datos`,
        );
      } catch (dbError) {
        console.error(
          '❌ Error al guardar URL de comprobante de retención en base de datos:',
          dbError,
        );

        // ROLLBACK: Eliminar el archivo de Dropbox si falla guardar en BD
        console.log(
          `🔄 Iniciando rollback: eliminando comprobante de retención de Dropbox...`,
        );
        try {
          await this.dropboxService.deleteFile(uploadedFilePath);
          console.log(
            `✅ Rollback completado: comprobante de retención eliminado de Dropbox`,
          );
        } catch (rollbackError) {
          console.error(
            '❌ Error durante rollback al eliminar comprobante de retención:',
            rollbackError,
          );
          throw new BadRequestException(
            'Error crítico: El comprobante de retención se subió a Dropbox pero no se pudo guardar en la base de datos, ' +
              'y tampoco se pudo eliminar de Dropbox. Contacte al administrador. ' +
              'Ruta del archivo: ' +
              uploadedFilePath,
          );
        }

        throw new BadRequestException(
          'El comprobante de retención se subió a Dropbox pero no se pudo guardar la URL en la base de datos. ' +
            'El archivo fue eliminado automáticamente. Por favor, intente nuevamente.',
        );
      }

      console.log(`🎉 Comprobante de retención procesado exitosamente`);

      return {
        ...result,
        message: `Comprobante de retención subido exitosamente como: ${result.fileName || 'archivo'}`,
      };
    } catch (error) {
      console.error(
        '❌ Error al subir comprobante de retención para orden de servicio:',
        error,
      );
      throw error;
    }
  }

  // ─── MULTIFACTURAS ────────────────────────────────────────────────────────

  @Get(':id/multifacturas')
  @HttpCode(HttpStatus.OK)
  async getMultifacturas(@Param('id') id: string) {
    return this.ordenServicioService.getMultifacturas(+id);
  }

  @Post(':id/multifacturas')
  @HttpCode(HttpStatus.OK)
  async saveMultifacturas(
    @Param('id') id: string,
    @Body()
    body: {
      rows: {
        id_detalle?: number;
        nro_serie?: string;
        nro_factura?: string;
        galones?: string;
        proyecto?: string;
      }[];
    },
  ) {
    return this.ordenServicioService.saveMultifacturas(+id, body.rows || []);
  }

  @Post(':id/multifacturas/:detalleId/upload-factura')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadMultifacturaFactura(
    @Param('id') id: string,
    @Param('detalleId') detalleId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file)
      throw new BadRequestException('No se ha proporcionado ningún archivo');

    const detalle =
      await this.ordenServicioService.getMultifacturaDetalle(+detalleId);
    if (detalle?.url_factura) {
      await this.dropboxService.deleteFileBySharedUrl(detalle.url_factura);
    }

    const orden = await this.ordenServicioService.getOrdenData(+id);
    const nombreArchivo = `factura-${orden.numero_orden}-det${detalleId}`;
    const result = await this.dropboxService.uploadOrdenFile(
      file.buffer,
      nombreArchivo,
      new Date(orden.fecha_registro),
      'ordenes-servicio',
      file.originalname,
    );

    await this.ordenServicioService.updateMultifacturaFileUrl(
      +detalleId,
      'factura',
      result.fileUrl,
    );
    return { message: 'Factura subida exitosamente', fileUrl: result.fileUrl };
  }

  @Post(':id/multifacturas/:detalleId/upload-guia')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file'))
  async uploadMultifacturaGuia(
    @Param('id') id: string,
    @Param('detalleId') detalleId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file)
      throw new BadRequestException('No se ha proporcionado ningún archivo');

    const detalle =
      await this.ordenServicioService.getMultifacturaDetalle(+detalleId);
    if (detalle?.url_guia) {
      await this.dropboxService.deleteFileBySharedUrl(detalle.url_guia);
    }

    const orden = await this.ordenServicioService.getOrdenData(+id);
    const nombreArchivo = `guia-${orden.numero_orden}-det${detalleId}`;
    const result = await this.dropboxService.uploadOrdenFile(
      file.buffer,
      nombreArchivo,
      new Date(orden.fecha_registro),
      'ordenes-servicio',
      file.originalname,
    );

    await this.ordenServicioService.updateMultifacturaFileUrl(
      +detalleId,
      'guia',
      result.fileUrl,
    );
    return { message: 'Guía subida exitosamente', fileUrl: result.fileUrl };
  }
}
