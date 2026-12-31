// Canal interno: nunca se toma de req.body ni de las cabeceras HTTP.
// Permite ejecutar los controladores históricos en una única transacción.
export const ENVIO_UNIFICADO=Symbol("envioUnificadoInterno");
