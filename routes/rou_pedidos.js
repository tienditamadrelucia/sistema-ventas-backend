import express from "express";
import {autenticar} from "../utils/controlCaja.js";
import {recibirFotografiasPedido} from "../utils/fotografiasPedidos.js";
import {
  productosParaPedidos,
  crearPedido,
  listarPedidos,
  consultarPedido,
  modificarPedido,
  enviarPedidoMonasterio,
  agregarFotografiasPedido,
  retirarFotografiaPedido,
  recibirPedidoMonasterio,
  iniciarElaboracionPedido,
  registrarPreparacionPedido,
  despacharPedidoTiendita,
  recibirDespachoTiendita,
  entregarPedidoCliente,
  alertasPedidos,
  cancelarPedido,
  corregirPreparacionPedido,
  corregirFechasDespacho,
  conciliarDespachoPedido,
  listarRegularizacionPedidos,
  buscarEntradasRegularizacion,
  regularizarEntradasPedido,
  vincularFacturaPedido, pedidoParaFacturar, consultarFacturaOrigen
} from "../controllers/pedidos.js";

const router=express.Router();

// TODAS LAS OPERACIONES REQUIEREN SESIÓN
router.use(autenticar);

// CONSULTAS GENERALES
router.get("/productos",productosParaPedidos);
router.get("/alertas",alertasPedidos);

// REGULARIZACIÓN DE ENTRADAS
router.get("/regularizacion",listarRegularizacionPedidos);
router.get("/:id/despachos/:envioId/regularizacion/:articuloId/entradas",buscarEntradasRegularizacion);
router.post("/:id/despachos/:envioId/regularizacion",regularizarEntradasPedido);

// CONSULTA DE PEDIDOS
router.get("/",listarPedidos);
router.get("/para-facturar/:numero",pedidoParaFacturar);
router.get("/factura-origen/:factura",consultarFacturaOrigen);
router.get("/:id",consultarPedido);

// REGISTRO Y MODIFICACIÓN
router.post("/",crearPedido);
router.put("/:id",modificarPedido);

// FOTOGRAFÍAS DE REFERENCIA
router.post("/:id/fotografias",recibirFotografiasPedido,agregarFotografiasPedido);
router.delete("/:id/fotografias/:fotografiaId",retirarFotografiaPedido);

// ENVÍO Y RECEPCIÓN EN EL MONASTERIO
router.post("/:id/enviar-monasterio",enviarPedidoMonasterio);
router.post("/:id/recibir-monasterio",recibirPedidoMonasterio);

// ELABORACIÓN Y PREPARACIÓN
router.post("/:id/iniciar-elaboracion",iniciarElaboracionPedido);
router.post("/:id/preparacion",registrarPreparacionPedido);
router.put("/:id/preparacion",corregirPreparacionPedido);

// DESPACHOS HACIA LA TIENDITA
router.post("/:id/despachos",recibirFotografiasPedido,despacharPedidoTiendita);

// RECEPCIÓN DE DESPACHOS EN TIENDITA
router.post("/:id/despachos/:envioId/recepcion",recibirFotografiasPedido,recibirDespachoTiendita);

// CORRECCIÓN DE FECHAS
router.patch("/:id/despachos/:envioId/corregir-fechas",corregirFechasDespacho);

// CONCILIACIÓN DE DESPACHOS
router.post("/:id/despachos/:envioId/conciliacion",conciliarDespachoPedido);

// FACTURACIÓN DE PEDIDOS
router.post("/:id/factura",vincularFacturaPedido);

// ENTREGA AL CLIENTE
router.post("/:id/entrega",entregarPedidoCliente);

// CANCELACIÓN
router.post("/:id/cancelar",cancelarPedido);

export default router;