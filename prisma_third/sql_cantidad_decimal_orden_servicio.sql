-- Permitir decimales en la cantidad de órdenes de servicio (igual que órdenes de compra).
-- Ejecutar manualmente en la BD terciaria inventariosayala2025 (NO usar prisma db push).

ALTER TABLE detalles_orden_servicio
  MODIFY COLUMN cantidad_solicitada DECIMAL(10,3) NOT NULL;
