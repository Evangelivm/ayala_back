import * as ExcelJS from 'exceljs';
import JSZip = require('jszip');

export interface FilaReporte {
  programacion: string | null;
  fecha: Date | null;
  m3: number | null;
}

const MESES = 'Ene Feb Mar Abr May Jun Jul Ago Set Oct Nov Dic'.split(' ');

const NS =
  'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const TIPO = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const escapar = (t: string) =>
  t
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const relaciones = (tipo: string, destino: string) =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="${REL}/${tipo}" Target="${destino}"/></Relationships>`;

const items = (total: number) =>
  `<items count="${total + 1}">` +
  Array.from({ length: total }, (_, i) => `<item x="${i}"/>`).join('') +
  '<item t="default"/></items>';

/**
 * Genera el xlsx agregando la hoja "Reporte" con una tabla dinámica:
 * suma de M3 por programación (filas) y mes (columnas).
 * ExcelJS no soporta agrupar fechas, por eso el XML de la tabla dinámica se
 * agrega a mano. Excel la calcula al abrir el archivo (refreshOnLoad).
 * Las filas van en el mismo orden que la hoja, con las sin fecha al final.
 * Debe llamarse con la hoja de datos como única hoja del libro.
 */
export async function escribirConReporte(
  wb: ExcelJS.Workbook,
  hojaDatos: ExcelJS.Worksheet,
  todas: FilaReporte[],
): Promise<Buffer> {
  const reporte = wb.addWorksheet('Reporte');
  // Excel no agrupa por mes si hay fechas vacías: la tabla dinámica toma solo
  // las filas con fecha (las que no tienen quedan al final de la hoja de datos)
  const filas = todas.filter((f) => f.fecha);
  const fechas = filas.map((f) => f.fecha!.getTime());

  // Sin fechas no hay meses que agrupar
  if (fechas.length === 0) {
    reporte.getCell('A3').value = 'Sin datos para los filtros seleccionados';
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  reporte.getColumn(1).width = 22;
  for (let c = 2; c <= 14; c++) reporte.getColumn(c).width = 12;

  const zip = await JSZip.loadAsync(await wb.xlsx.writeBuffer());

  const min = new Date(fechas.reduce((a, b) => Math.min(a, b)));
  const max = new Date(fechas.reduce((a, b) => Math.max(a, b)));
  const iso = (d: Date) => d.toISOString().slice(0, 19);
  const anioMin = min.getUTCFullYear();
  const anios = Array.from(
    { length: max.getUTCFullYear() - anioMin + 1 },
    (_, i) => String(anioMin + i),
  );
  // Con más de un año se agrega el campo "Años" para no mezclar los meses
  const variosAnios = anios.length > 1;

  const columnas = hojaDatos.columns.map((c) => ({
    key: c.key as string,
    nombre: String(c.header),
  }));
  const idx = (key: string) => columnas.findIndex((c) => c.key === key);
  const iFecha = idx('fecha');
  const iProg = idx('programacion');
  const iM3 = idx('m3');
  const iAnios = columnas.length;

  const programaciones = [
    ...new Map(
      filas.map((f) => [f.programacion?.toUpperCase() ?? '', f.programacion]),
    ).values(),
  ].sort((a, b) => (!a ? 1 : !b ? -1 : a.localeCompare(b, 'es')));
  const hayProgVacia = programaciones.some((p) => !p);

  const m3 = filas.flatMap((f) => (f.m3 === null ? [] : [f.m3]));
  const atributosM3 = m3.length
    ? `containsString="0" containsNumber="1" minValue="${m3.reduce((a, b) => Math.min(a, b))}" maxValue="${m3.reduce((a, b) => Math.max(a, b))}"` +
      (m3.length < filas.length
        ? ' containsBlank="1"'
        : ' containsSemiMixedTypes="0"')
    : 'containsNonDate="0" containsString="0" containsBlank="1"';

  const grupo = (por: string, nombres: string[]) =>
    `<rangePr groupBy="${por}" startDate="${iso(min)}" endDate="${iso(max)}"/>` +
    `<groupItems count="${nombres.length + 2}">` +
    ['<inicio', ...nombres, '>fin']
      .map((n) => `<s v="${escapar(n)}"/>`)
      .join('') +
    '</groupItems>';

  const camposCache = columnas.map((col, i) => {
    let contenido = '<sharedItems/>';
    if (i === iFecha) {
      contenido =
        `<sharedItems containsSemiMixedTypes="0" containsNonDate="0" containsDate="1" containsString="0" minDate="${iso(min)}" maxDate="${iso(max)}"/>` +
        `<fieldGroup${variosAnios ? ` par="${iAnios}"` : ''} base="${iFecha}">` +
        `${grupo('months', MESES)}</fieldGroup>`;
    } else if (i === iProg) {
      contenido =
        `<sharedItems${hayProgVacia ? ' containsBlank="1"' : ''} count="${programaciones.length}">` +
        programaciones
          .map((p) => (p ? `<s v="${escapar(p)}"/>` : '<m/>'))
          .join('') +
        '</sharedItems>';
    } else if (i === iM3) {
      contenido = `<sharedItems ${atributosM3}/>`;
    }
    return `<cacheField name="${escapar(col.nombre)}" numFmtId="${i === iFecha ? 14 : 0}">${contenido}</cacheField>`;
  });
  if (variosAnios) {
    camposCache.push(
      `<cacheField name="Años" numFmtId="0" databaseField="0">` +
        `<fieldGroup base="${iFecha}">${grupo('years', anios)}</fieldGroup></cacheField>`,
    );
  }

  const camposTabla = camposCache.map((_, i) => {
    let atributos = '';
    let contenido = '';
    if (i === iProg) {
      atributos = ' axis="axisRow"';
      contenido = items(programaciones.length);
    } else if (i === iFecha) {
      atributos = ' axis="axisCol"';
      contenido = items(MESES.length + 2);
    } else if (i === iAnios) {
      atributos = ' axis="axisCol" defaultSubtotal="0"';
      contenido =
        `<items count="${anios.length + 2}">` +
        Array.from(
          { length: anios.length + 2 },
          (_, j) => `<item x="${j}" sd="1"/>`,
        ).join('') +
        '</items>';
    } else if (i === iM3) {
      atributos = ' dataField="1"';
    }
    return `<pivotField${atributos} showAll="0">${contenido}</pivotField>`;
  });

  const camposColumna = variosAnios ? [iAnios, iFecha] : [iFecha];
  const ultimaFila = filas.length + 1;
  const ultimaColumna = hojaDatos.getColumn(columnas.length).letter;

  zip.file(
    'xl/pivotCache/pivotCacheDefinition1.xml',
    `${XML}<pivotCacheDefinition ${NS} saveData="0" refreshOnLoad="1" createdVersion="6" refreshedVersion="6" minRefreshableVersion="3">` +
      `<cacheSource type="worksheet"><worksheetSource ref="A1:${ultimaColumna}${ultimaFila}" sheet="${escapar(hojaDatos.name)}"/></cacheSource>` +
      `<cacheFields count="${camposCache.length}">${camposCache.join('')}</cacheFields></pivotCacheDefinition>`,
  );
  zip.file(
    'xl/pivotTables/pivotTable1.xml',
    `${XML}<pivotTableDefinition ${NS} name="ReporteM3" cacheId="1" dataCaption="Valores" applyNumberFormats="0" applyBorderFormats="0" applyFontFormats="0" applyPatternFormats="0" applyAlignmentFormats="0" applyWidthHeightFormats="0" useAutoFormatting="1" itemPrintTitles="1" createdVersion="6" updatedVersion="6" minRefreshableVersion="3" indent="0" multipleFieldFilters="0">` +
      `<location ref="A3:C5" firstHeaderRow="1" firstDataRow="${camposColumna.length + 1}" firstDataCol="1"/>` +
      `<pivotFields count="${camposTabla.length}">${camposTabla.join('')}</pivotFields>` +
      `<rowFields count="1"><field x="${iProg}"/></rowFields>` +
      `<colFields count="${camposColumna.length}">${camposColumna.map((c) => `<field x="${c}"/>`).join('')}</colFields>` +
      `<dataFields count="1"><dataField name="Suma de M3" fld="${iM3}" baseField="0" baseItem="0" numFmtId="4"/></dataFields>` +
      `<pivotTableStyleInfo name="PivotStyleLight16" showRowHeaders="1" showColHeaders="1" showRowStripes="0" showColStripes="0" showLastColumn="1"/>` +
      `</pivotTableDefinition>`,
  );
  zip.file(
    'xl/pivotTables/_rels/pivotTable1.xml.rels',
    relaciones(
      'pivotCacheDefinition',
      '../pivotCache/pivotCacheDefinition1.xml',
    ),
  );
  zip.file(
    `xl/worksheets/_rels/sheet${reporte.id}.xml.rels`,
    relaciones('pivotTable', '../pivotTables/pivotTable1.xml'),
  );

  // Registrar las partes nuevas en el paquete
  const editar = async (ruta: string, buscar: string, nuevo: string) => {
    const texto = await zip.file(ruta)!.async('string');
    if (!texto.includes(buscar)) {
      throw new Error(`No se pudo agregar la tabla dinámica en ${ruta}`);
    }
    zip.file(ruta, texto.replace(buscar, () => nuevo));
  };
  await editar(
    '[Content_Types].xml',
    '</Types>',
    `<Override PartName="/xl/pivotCache/pivotCacheDefinition1.xml" ContentType="${TIPO}.pivotCacheDefinition+xml"/>` +
      `<Override PartName="/xl/pivotTables/pivotTable1.xml" ContentType="${TIPO}.pivotTable+xml"/></Types>`,
  );
  await editar(
    'xl/_rels/workbook.xml.rels',
    '</Relationships>',
    `<Relationship Id="rIdPivot" Type="${REL}/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/></Relationships>`,
  );
  // pivotCaches va después de calcPr según el esquema
  const libro = await zip.file('xl/workbook.xml')!.async('string');
  const calcPr = libro.match(/<calcPr[^>]*\/>/)?.[0] ?? '</definedNames>';
  await editar(
    'xl/workbook.xml',
    calcPr,
    `${calcPr}<pivotCaches><pivotCache cacheId="1" r:id="rIdPivot"/></pivotCaches>`,
  );

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
