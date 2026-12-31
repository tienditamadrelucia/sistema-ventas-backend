import mongoose from "mongoose";
import Pedido from "../models/Pedido.js";
import Venta from "../models/dbVentas.js";
import Vendidos from "../models/dbVendidos.js";
import Producto from "../models/Producto.js";
import Cliente from "../models/Cliente.js";
import Salida from "../models/dbSalidas.js";
import Entrada from "../models/Entrada.js";
import {configuracionHuevos} from "./inventarioHuevos.js";
import {fallo,comprobarAcceso,comprobarPeriodoTrasladado,comprobarAbierta} from "./controlCaja.js";
import {tocarDias} from "./transaccionCaja.js";
import {entregaDirectaRubio} from "./controlPedidos.js";
import {sedeCredito} from "./saldoCredito.js";
import {saldoInventario,filtroSedeStock,comprobarDescuentoRetroactivo} from "./saldoInventario.js";

// =========================================================
// FUNCIONES AUXILIARES
// =========================================================
const coleccion=()=>mongoose.connection.db.collection("vinculosPedidosVentas");
const id=v=>String(v||"");
const cantidad=v=>Math.round(Number(v)*1e6)/1e6;
const suma=(a,b)=>cantidad(a+b);
const normalizar=v=>String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim().replace(/\s+/g," ").toUpperCase();
const diaEntrega=f=>new Date(f).toLocaleDateString("sv-SE",{timeZone:"America/Caracas"});
function agregar(m,k,n){m.set(k,suma(m.get(k)||0,n));}
function cantidadesPedido(p){
  const solicitado=new Map(),entregado=new Map();
  for(const a of p.articulos){
    agregar(solicitado,id(a.productoId),a.cantidad);
    agregar(entregado,id(a.productoId),a.cantidadEntregada||0);
  }
  return {solicitado,entregado};
}

// =========================================================
// IDENTIFICAR LA FACTURA (SOPORTA VÍNCULOS ANTERIORES)
// =========================================================
const idVentaVinculo=v=>v.ventaId||v._id;
function filtroVentaVinculos(ventaId){
  const oid=new mongoose.Types.ObjectId(ventaId);
  return {$or:[{_id:oid},{ventaId:oid}]};
}
export async function ventaVinculada(ventaId,session){
  return coleccion().findOne(filtroVentaVinculos(ventaId),{session});
}

// =========================================================
// CONSULTAR FACTURACIÓN DE LOS PEDIDOS
// =========================================================
export async function facturacionPedidos(pedidos,session){
  const vinculos=await coleccion().find({pedidoId:{$in:pedidos.map(p=>p._id)}},{session}).sort({creadoEl:1,_id:1}).toArray();
  const ventas=await Venta.find({_id:{$in:vinculos.map(idVentaVinculo)}}).select("factura estado").session(session||null).lean();
  const porVenta=new Map(ventas.map(v=>[id(v._id),v])),porPedido=new Map();
  for(const v of vinculos){
    const k=id(v.pedidoId);
    if(!porPedido.has(k))porPedido.set(k,[]);
    porPedido.get(k).push(v);
  }
  return new Map(pedidos.map(p=>[id(p._id),resumenFacturacion(p,porPedido.get(id(p._id))||[],porVenta)]));
}
export async function facturacionPedido(p,session){
  return (await facturacionPedidos([p],session)).get(id(p._id));
}

// =========================================================
// RESUMEN DE FACTURACIÓN DEL PEDIDO
// =========================================================
// =========================================================
// RESUMEN DE FACTURACIÓN DEL PEDIDO
// =========================================================
function resumenFacturacion(p,vinculos,porVenta){
  const {solicitado,entregado}=cantidadesPedido(p);
  const facturado=new Map();

  for(const v of vinculos){
    for(const l of v.lineas){
      agregar(facturado,id(l.productoId),l.cantidad);
    }
  }

  const pendientes=[],pendientesFacturar=[];
  let faltaEntregaFacturada=false,faltaFacturar=false;

  for(const [productoId,total] of solicitado){
    const porFacturar=cantidad(total-(facturado.get(productoId)||0));
    const sinFactura=cantidad(Math.max(0,
      (entregado.get(productoId)||0)-(facturado.get(productoId)||0)
    ));

    const articulo=p.articulos.find(a=>id(a.productoId)===productoId);
    const datos={
      productoId,
      codigo:articulo?.codigo,
      descripcion:articulo?.descripcion
    };

    if(porFacturar>0){
      faltaFacturar=true;
      pendientesFacturar.push({...datos,cantidad:porFacturar});
    }

    if((facturado.get(productoId)||0)>(entregado.get(productoId)||0)){
      faltaEntregaFacturada=true;
    }

    if(sinFactura>0){
      pendientes.push({...datos,cantidad:sinFactura});
    }
  }

  const facturas=vinculos.map(v=>({
    ventaId:idVentaVinculo(v),
    factura:v.factura,
    estado:porVenta.get(id(idVentaVinculo(v)))?.estado||"POR_VERIFICAR",
    pagoTercero:v.pagoTercero?{
      clienteFactura:v.pagoTercero.clienteFactura,
      motivo:v.pagoTercero.motivo
    }:null
  }));

  const estado=pendientes.length?"PENDIENTE_FACTURAR":
    !facturas.length?"SIN_FACTURA":
    facturas.some(f=>f.estado!=="CONTADO")?"PENDIENTE_PAGO":
    faltaFacturar?"FACTURADO_PARCIAL":
    faltaEntregaFacturada?"PAGADO_PENDIENTE_ENTREGA":"PAGADO";

  return {estado,pendientes,pendientesFacturar,faltaFacturar,facturas};
}

// =========================================================
// IDENTIFICAR ENTREGAS REALES AL CLIENTE
// =========================================================
function eventosEntrega(p){
  const eventos=[];
  for(const h of p.historial||[]){
    if(!["ENTREGA_COMPLETA_CLIENTE","ENTREGA_PARCIAL_CLIENTE"].includes(h.accion))continue;
    const fecha=h.cambios?.fechaEntregaReal||h.fecha;
    const d=diaEntrega(fecha);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(d))throw fallo(409,"Hay una fecha de entrega inválida.");
    for(const a of h.cambios?.articulos||[]){
      const n=cantidad(a.cantidadEntregada);
      if(!Number.isFinite(n)||n<=0)throw fallo(409,"Hay una cantidad de entrega inválida.");
      eventos.push({
        clave:id(h._id)+":"+id(a.articuloId),
        productoId:id(a.productoId),
        articuloId:a.articuloId,
        fecha:d,cantidad:n,usada:0
      });
    }
  }
  const {entregado}=cantidadesPedido(p);
  const total=new Map();
  for(const e of eventos)agregar(total,e.productoId,e.cantidad);
  for(const [k,n] of entregado){
    if(n!==cantidad(total.get(k)||0))throw fallo(409,"El historial de entregas no coincide con las cantidades del pedido. Revíselo antes de facturar.");
  }
  return eventos.sort((a,b)=>a.fecha.localeCompare(b.fecha)||a.clave.localeCompare(b.clave));
}

// =========================================================
// VALIDAR PRODUCTOS CON CONTROL ESPECIAL
// =========================================================
async function productoNormal(productoId,sede,session){
  const config=await configuracionHuevos(session);
  if(config&&[config.productoMonasterioId,config.productoTienditaId].map(id).includes(id(productoId))){
    throw fallo(409,"El producto requiere control especial de huevos.");
  }
  if(await Entrada.exists({
    productoId,$or:[
      {loteId:{$ne:null}},
      {produccionId:{$ne:null}},
      {envioId:{$ne:null}}
    ]
  }).session(session)){
    throw fallo(409,"El producto requiere control por lote. Revise su entrega desde el módulo correspondiente.");
  }
  const p=await Producto.findOne({_id:productoId,...filtroSedeStock(sede)}).session(session).lean();
  if(!p)throw fallo(409,"El producto no existe en la sede.");
  return p;
}

// =========================================================
// REGISTRAR DESCUENTO DE INVENTARIO POR ENTREGA
// =========================================================
async function registrarEntregaVenta(p,v,l,e,n,req,session){
  const producto=await productoNormal(l.productoId,v.sede,session);
  const fecha=new Date(e.fecha+"T00:00:00.000Z");
  await tocarDias([{fecha,sede:v.sede}],session);
  await comprobarPeriodoTrasladado(fecha,v.sede,session);
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR")await comprobarAbierta(fecha,v.sede,session);
  // No adoptar ni duplicar ajustes manuales sin verificar.
  if(await Salida.exists({
    productoId:l.productoId,
    ...filtroSedeStock(v.sede),
    fecha:{$gte:fecha,$lt:new Date(fecha.getTime()+86400000)},
    observacion:/AJUSTE/i
  }).session(session)){
    throw fallo(409,"Hay una salida por ajuste de este producto en la fecha de entrega. La administradora debe comprobarla antes de vincular.");
  }
  const bloqueo=await Producto.updateOne({_id:producto._id},{$inc:{__v:1}},{session});
  if(bloqueo.matchedCount!==1)throw fallo(409,"El producto cambió durante la operación.");
  const saldo=await saldoInventario(producto,v.sede,session);
  if(saldo.stockReal===null||saldo.stockReal+1e-6<n){
    throw fallo(409,"No hay saldo de inventario confirmado suficiente para registrar la entrega de "+producto.descripcion+".");
  }

  // COMPROBAR EXISTENCIAS EN ENTREGAS RETROACTIVAS
if(e.fecha<diaEntrega(new Date())){
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
    await comprobarDescuentoRetroactivo(producto,v.sede,fecha,n,session);
  }else{
    const hoy=new Date(diaEntrega(new Date())+"T00:00:00.000Z");
    const alertas=[];
    for(let dia=new Date(fecha);dia<=hoy;dia.setUTCDate(dia.getUTCDate()+1)){
      const d=dia.toISOString().slice(0,10);
      const s=await saldoInventario(producto,v.sede,session,{hasta:new Date(+dia+86400000)});
      if(!Number.isFinite(s.stockReal))throw fallo(409,"No se pudo verificar el inventario de "+producto.descripcion+".");
      if(s.fechaBase&&s.fechaBase>fecha)throw fallo(409,"Existe una base de inventario posterior a la entrega. Requiere conciliación.");
      const restante=cantidad(s.stockReal-n);
      if(restante< -0.000001){
        if(+dia===+fecha||+dia===+hoy)throw fallo(409,"Existencia insuficiente de "+producto.descripcion+" al "+d+".");
        alertas.push({fecha:d,saldo:restante});
      }
    }
    if(alertas.length){
      const h=p.historial.find(x=>id(x._id)===e.clave.split(":")[0]);
      if(!h)throw fallo(409,"No se encontró el historial de la entrega.");
      const aviso="ADVERTENCIA DE INVENTARIO: "+producto.descripcion+
        " presenta saldo negativo intermedio. Primer día: "+alertas[0].fecha+
        ". Requiere conciliación.";
      const observacion=[h.observaciones,aviso].filter(Boolean).join("\n");
      const cambios={
        $push:{"historial.$.cambios.alertasInventario":{
          productoId:l.productoId,cantidad:n,fechaEntrega:e.fecha,saldos:alertas,
          registradoPor:req.usuarioCaja._id,fechaRegistro:new Date()
        }}
      };
      if(observacion.length<=2000)cambios.$set={"historial.$.observaciones":observacion};
      const r=await Pedido.collection.updateOne({_id:p._id,"historial._id":h._id},cambios,{session});
      if(r.matchedCount!==1)throw fallo(409,"No se pudo registrar la advertencia de inventario.");
      if(observacion.length<=2000)h.observaciones=observacion;
    }
  }
}

  const vendido=await Vendidos.findOne({
    _id:l.vendidoId,factura:v.factura,productoId:l.productoId,...filtroSedeStock(v.sede)
  }).session(session);
  if(!vendido||vendido.descuentaInventario!==false){
    throw fallo(409,"El detalle de venta ya no coincide con la facturación del pedido.");
  }
  if(vendido.entregasPedido?.some(a=>a.eventoEntrega===e.clave)){
    throw fallo(409,"La entrega ya existe en la venta; revise su vinculación.");
  }
  if(!vendido.entregasPedido)vendido.entregasPedido=[];
  vendido.entregasPedido.push({
    pedidoId:p._id,
    articuloPedidoId:e.articuloId,
    eventoEntrega:e.clave,
    fecha,cantidad:n,
    registradoPor:req.usuarioCaja._id
  });
  await vendido.save({session});
  return vendido.entregasPedido[vendido.entregasPedido.length-1]._id;
}

// =========================================================
// APLICAR ENTREGAS A LAS FACTURAS VINCULADAS
// =========================================================
export async function aplicarEntregasFacturadas(p,req,session){
  const vinculos=await coleccion().find({pedidoId:p._id},{session}).sort({creadoEl:1,_id:1}).toArray();
  if(!vinculos.length)return;
  const eventos=eventosEntrega(p),porClave=new Map(eventos.map(e=>[e.clave,e]));
  for(const v of vinculos)for(const a of v.aplicaciones||[]){
    const e=porClave.get(a.evento);
    if(!e)throw fallo(409,"Falta una entrega ya vinculada.");
    const l=v.lineas.find(l=>id(l.vendidoId)===id(a.vendidoId));
    if(!l||id(l.productoId)!==e.productoId||!Number.isFinite(a.cantidad)||a.cantidad<=0){
      throw fallo(409,"Hay una aplicación de entrega inconsistente.");
    }
    if(!l.descontado){
      const vendido=await Vendidos.findById(l.vendidoId).session(session).lean();
      const entrega=vendido?.entregasPedido?.find(x=>id(x._id)===id(a.entregaVentaId));
      if(!entrega||entrega.eventoEntrega!==e.clave||id(entrega.pedidoId)!==id(p._id)||cantidad(entrega.cantidad)!==cantidad(a.cantidad)){
        throw fallo(409,"La entrega vinculada no coincide con el detalle de la venta.");
      }
    }
    e.usada=suma(e.usada,a.cantidad);
    if(e.usada>e.cantidad)throw fallo(409,"Hay entregas duplicadas en la facturación.");
  }
  for(const v of vinculos){
    const aplicaciones=[...(v.aplicaciones||[])];
    for(const l of v.lineas){
      let falta=cantidad(l.cantidad-aplicaciones.filter(a=>id(a.vendidoId)===id(l.vendidoId)).reduce((s,a)=>suma(s,a.cantidad),0));
      for(const e of eventos){
        if(falta<=0)break;
        if(e.productoId!==id(l.productoId))continue;
        const n=cantidad(Math.min(falta,e.cantidad-e.usada));
        if(n<=0)continue;
        const entregaVentaId=l.descontado?null:await registrarEntregaVenta(p,v,l,e,n,req,session);
        aplicaciones.push({
          evento:e.clave,
          vendidoId:l.vendidoId,
          productoId:l.productoId,
          cantidad:n,
          fecha:e.fecha,
          entregaVentaId
        });
        e.usada=suma(e.usada,n);
        falta=cantidad(falta-n);
      }
    }
    if(aplicaciones.length!==(v.aplicaciones||[]).length){
      await coleccion().updateOne({_id:v._id},{$set:{aplicaciones}},{session});
    }
  }
}

// =========================================================
// DISTRIBUIR UNA FACTURA ENTRE VARIOS PEDIDOS
// =========================================================
// =========================================================
// DISTRIBUIR LA FACTURA SIN SUPERAR LOS SALDOS DE CADA PARTE
// =========================================================
export function distribuirFacturaPedido(
  vendidos,solicitado,entregado,anteriores,otrosVinculos,nueva=false,seleccion=null
){
  const usadoPedido=new Map();
  const usadoFactura=new Map();
  const porRenglon=new Map(vendidos.map(l=>[id(l._id),l]));

  for(const v of anteriores){
    for(const l of v.lineas||[]){
      if(!Number.isFinite(l.cantidad)||l.cantidad<=0){
        throw fallo(409,"Cantidad vinculada inválida.");
      }
      agregar(usadoPedido,id(l.productoId),l.cantidad);
    }
  }

  for(const v of otrosVinculos){
    for(const l of v.lineas||[]){
      const original=porRenglon.get(id(l.vendidoId));

      if(!original||id(original.productoId)!==id(l.productoId)||
        !Number.isFinite(l.cantidad)||l.cantidad<=0){
        throw fallo(409,"Una vinculación existente no coincide con la factura.");
      }

      agregar(usadoFactura,id(l.vendidoId),l.cantidad);
    }
  }

  const lineas=[],restantes=[];
  if(seleccion&&(!nueva||!(seleccion instanceof Map)||!seleccion.size))throw fallo(400,"Selección de artículos inválida.");
  if(seleccion&&[...seleccion.keys()].some(k=>!porRenglon.has(k)))throw fallo(409,"Un artículo seleccionado no pertenece a la factura.");

  for(const l of vendidos){
    const k=id(l.productoId);
    const r=id(l._id);
    const total=cantidad(l.cantidad);
    const disponible=cantidad(total-(usadoFactura.get(r)||0));

    if(!Number.isFinite(total)||total<=0||disponible<0){
      throw fallo(409,"La factura tiene cantidades inconsistentes.");
    }

    // Las otras filas pueden ser ventas directas u otros pedidos.
    if(seleccion&&!seleccion.has(r))continue;
    const objetivo=seleccion?seleccion.get(r):total;
    if(seleccion&&(!Number.isFinite(objetivo)||objetivo<=0||objetivo>disponible))throw fallo(409,"La cantidad disponible de la factura cambió.");
    // PERMITIR FACTURACIÓN ANTES DE LA ENTREGA
    if(nueva&&l.descuentaInventario!==false){
      throw fallo(409,
        "La nueva factura del pedido no debe descontar inventario anticipadamente."
      );
    }

    const max=solicitado.get(k)||0;
    const pendiente=cantidad(Math.max(0,max-(usadoPedido.get(k)||0)));
    const n=cantidad(Math.min(disponible,pendiente,seleccion?objetivo:Infinity));

    if(nueva&&n!==objetivo){
      throw fallo(409,
        "La nueva factura contiene productos o cantidades que exceden lo pendiente de facturar del pedido."
      );
    }

    if(n>0){
      agregar(usadoPedido,k,n);
      lineas.push({
        vendidoId:l._id,
        productoId:l.productoId,
        cantidad:n,
        descontado:l.descuentaInventario!==false
      });
    }

    if(disponible>n){
      restantes.push({
        vendidoId:l._id,
        productoId:l.productoId,
        cantidad:cantidad(disponible-n)
      });
    }
  }

  if(!lineas.length){
    throw fallo(409,
      "La factura no tiene productos disponibles que correspondan a este pedido."
    );
  }

  return {lineas,restantes};
}

// =========================================================
// VINCULAR FACTURA EXISTENTE AL PEDIDO
// =========================================================
export async function vincularVentaPedido({
  pedidoId,venta,req,session,nueva=false,vistaPrevia=false,
  confirmacion=null,permitirPagoTercero=false,motivoTercero=null,seleccion=null
}){
  if(!session?.inTransaction()){
    throw fallo(500,"Falta la transacción de facturación.");
  }
  if(!mongoose.isValidObjectId(pedidoId)){
    throw fallo(400,"Pedido inválido.");
  }
  const p=await Pedido.findById(pedidoId).session(session);
  if(!p||p.estado==="CANCELADO"){
    throw fallo(409,"El pedido no está disponible.");
  }
  const sede=entregaDirectaRubio(p)?"MONASTERIO":"TIENDITA";
  comprobarAcceso(req,sede);
  if(
    (venta.sede||"TIENDITA")!==sede||
    venta.tipoMovimiento==="OTRO_INGRESO"||
    !["CONTADO","CREDITO"].includes(venta.estado)
  ){
    throw fallo(409,"La factura no corresponde a la sede de entrega.");
  }

  // =========================================================
  // COMPROBAR VINCULACIONES EXISTENTES
  // =========================================================
  const otrosVinculos=await coleccion()
    .find(filtroVentaVinculos(venta._id),{session}).toArray();
  const previos=otrosVinculos.filter(v=>id(v.pedidoId)===id(p._id));
  if(previos.length>1){
    throw fallo(409,"La factura tiene vinculaciones duplicadas con este pedido.");
  }
  if(previos.length){
    if(vistaPrevia){
      return {
        yaVinculada:true,
        facturacion:await facturacionPedido(p,session)
      };
    }
    await aplicarEntregasFacturadas(p,req,session);
    return facturacionPedido(p,session);
  }

  // =========================================================
  // COMPROBAR CLIENTE DE LA FACTURA
  // =========================================================
  const cliente=await Cliente.findOne({
    identificacion:venta.cliente
  }).session(session).lean();

  if(!cliente){
    throw fallo(409,"No se pudo identificar al cliente de la factura.");
  }

  const clienteDistinto=p.clienteId
    ?id(p.clienteId)!==id(cliente._id)
    :normalizar(cliente.nombreCompleto)!==normalizar(p.cliente);

  // =========================================================
  // AUTORIZACIÓN ADMINISTRATIVA DE FACTURAS DE TERCEROS
  // =========================================================
  let excepcionCliente=null;
  let motivoAutorizado=null;

  if(clienteDistinto){
    if(
      !permitirPagoTercero||
      nueva||
      req.usuarioCaja?.rol!=="ADMINISTRADOR"
    ){
      throw fallo(409,"El cliente de la factura no coincide con el pedido. La administradora debe autorizar la vinculación por número de factura.");
    }

    excepcionCliente={
      clientePedido:String(p.cliente||""),
      clientePedidoId:id(p.clienteId),
      clienteFactura:String(cliente.nombreCompleto||venta.cliente),
      clienteFacturaId:id(cliente._id),
      identificacionFactura:String(venta.cliente||"")
    };

    if(!vistaPrevia){
      motivoAutorizado=typeof motivoTercero==="string"
        ?motivoTercero.trim():"";

      if(!confirmacion||motivoAutorizado.length<5||motivoAutorizado.length>500){
        throw fallo(400,"Confirme la vinculación e indique un motivo de 5 a 500 caracteres.");
      }
    }
  }

  // =========================================================
  // DISTRIBUIR PRODUCTOS DE LA FACTURA
  // =========================================================
  const vendidos=await Vendidos.find({
    factura:venta.factura,
    ...sedeCredito(sede)
  }).sort({_id:1}).session(session).lean();

  if(!vendidos.length){
    throw fallo(409,"No hay productos en la factura.");
  }

  const {solicitado,entregado}=cantidadesPedido(p);
  const anteriores=await coleccion()
    .find({pedidoId:p._id},{session}).toArray();

  const {lineas,restantes}=distribuirFacturaPedido(
    vendidos,solicitado,entregado,anteriores,otrosVinculos,nueva,seleccion
  );

  // =========================================================
  // CONTROLAR DESCUENTOS DE INVENTARIO
  // =========================================================
  const consumido=new Map();

  for(const v of anteriores){
    for(const a of v.aplicaciones||[]){
      agregar(consumido,id(a.productoId),a.cantidad);
    }
  }

  for(const l of lineas){
    if(l.descontado){
      if(venta.estado!=="CONTADO"){
        throw fallo(409,"La factura tiene un descuento histórico de inventario por revisar.");
      }
      const k=id(l.productoId);
      if(suma(consumido.get(k)||0,l.cantidad)>(entregado.get(k)||0)){
        throw fallo(409,"La factura ya descontó mercancía pendiente de entrega. Solicite la regularización del anticipo.");
      }
      agregar(consumido,k,l.cantidad);
    }else{
      await productoNormal(l.productoId,sede,session);
    }
  }

  // =========================================================
  // GENERAR VISTA PREVIA PARA CONFIRMAR
  // =========================================================
  const datosPropuesta=lineas.map(l=>({
    vendidoId:id(l.vendidoId),
    productoId:id(l.productoId),
    cantidad:l.cantidad
  }));

  const firma=JSON.stringify({
    ventaId:id(venta._id),
    versionVenta:venta.__v??0,
    pedidoId:id(p._id),
    versionPedido:p.__v,
    datosPropuesta,
    lineas:lineas.map(l=>l.descontado),
    ...(excepcionCliente?{excepcionCliente}:{})
  });

  if(vistaPrevia){
    return {
      firma,
      excepcionCliente,
      lineas:datosPropuesta.map(l=>{
        const a=p.articulos.find(a=>id(a.productoId)===l.productoId);
        return {
          ...l,
          codigo:a?.codigo,
          descripcion:a?.descripcion||l.productoId
        };
      }),
      restantes
    };
  }

  if(confirmacion!==null&&confirmacion!==firma){
    throw fallo(409,"Las cantidades disponibles cambiaron. Consulte la factura nuevamente.");
  }

  if(!nueva&&restantes.length&&confirmacion===null){
    throw fallo(409,"La factura incluye otros productos o cantidades. Consulte y confirme la distribución desde la pantalla actualizada de Pedidos.");
  }

  // =========================================================
  // BLOQUEAR OPERACIONES SIMULTÁNEAS
  // =========================================================
  const lock=await Pedido.updateOne(
    {_id:p._id,__v:p.__v},
    {$inc:{__v:1}},
    {session}
  );

  if(lock.matchedCount!==1){
    throw fallo(409,"El pedido cambió. Consulte de nuevo.");
  }

  const bloqueoVenta=await Venta.collection.updateOne(
    {_id:venta._id},
    {$inc:{__v:1}},
    {session}
  );

  if(bloqueoVenta.matchedCount!==1){
    throw fallo(409,"La factura cambió. Consulte de nuevo.");
  }

  // =========================================================
  // REGISTRAR VINCULACIÓN Y AUTORIZACIÓN
  // =========================================================
  await coleccion().insertOne({
    ventaId:venta._id,
    pedidoId:p._id,
    sede,
    factura:venta.factura,
    lineas,
    aplicaciones:[],
    creadoEl:new Date(),
    usuarioId:req.usuarioCaja._id,
    ...(excepcionCliente?{
      pagoTercero:{
        ...excepcionCliente,
        motivo:motivoAutorizado,
        autorizadoPor:req.usuarioCaja._id,
        fecha:new Date()
      }
    }:{})
  },{session});

  await aplicarEntregasFacturadas(p,req,session);
  return facturacionPedido(p,session);
}
// =========================================================
// COMPROBAR ENTREGAS ANTES DEL CIERRE MENSUAL DE INVENTARIO
// =========================================================
export async function incidenciasEntregasCierre(sede,inicio,fin,session){
  const desde=inicio.toISOString().slice(0,10),hasta=fin.toISOString().slice(0,10);
  const pedidos=(await Pedido.find({
    estado:{$ne:"CANCELADO"},
    "articulos.cantidadEntregada":{$gt:0}
  }).select("numero estado sedeOrigen lugarEntrega fechaPedido fechaEntregaCompleta historial articulos").session(session).lean())
    .filter(p=>{
      const fechaPedido=p.fechaPedido?diaEntrega(p.fechaPedido):"";
      const fechaCompleta=p.fechaEntregaCompleta?diaEntrega(p.fechaEntregaCompleta):"";
      return (entregaDirectaRubio(p)?"MONASTERIO":"TIENDITA")===sede&&
        (!/^\d{4}-\d{2}-\d{2}$/.test(fechaPedido)||fechaPedido<hasta)&&
        (!/^\d{4}-\d{2}-\d{2}$/.test(fechaCompleta)||fechaCompleta>=desde);
    });
  const vinculos=await coleccion().find({
    pedidoId:{$in:pedidos.map(p=>p._id)}
  },{session}).toArray();
  const vendidos=await Vendidos.find({
    _id:{$in:vinculos.flatMap(v=>(v.lineas||[]).map(l=>l.vendidoId))}
  }).select("factura productoId sede descuentaInventario entregasPedido").session(session).lean();
  const ventas=await Venta.find({
    _id:{$in:vinculos.map(idVentaVinculo)}
  }).select("factura sede estado").session(session).lean();
  const porVendido=new Map(vendidos.map(v=>[id(v._id),v]));
  const porVenta=new Map(ventas.map(v=>[id(v._id),v]));
  const porPedido=new Map();
  for(const v of vinculos){
    const k=id(v.pedidoId);
    if(!porPedido.has(k))porPedido.set(k,[]);
    porPedido.get(k).push(v);
  }
  const incidencias=[];
  for(const p of pedidos){
    const numero="PED-"+String(p.numero).padStart(6,"0");
    try{
      const eventos=eventosEntrega(p);
      for(const e of eventos){
        if(e.fecha<desde||e.fecha>=hasta)continue;
        let facturada=0;
        const usadas=new Set();
        for(const v of porPedido.get(id(p._id))||[]){
          for(const a of v.aplicaciones||[]){
            if(a.evento!==e.clave)continue;
            const l=(v.lineas||[]).find(x=>id(x.vendidoId)===id(a.vendidoId));
            const vendido=porVendido.get(id(a.vendidoId));
            const venta=porVenta.get(id(idVentaVinculo(v)));
            if(!l||!vendido||!venta||id(l.productoId)!==e.productoId||
              id(vendido.productoId)!==e.productoId||vendido.factura!==v.factura||
              venta.factura!==v.factura||(venta.sede||"TIENDITA")!==sede||
              (vendido.sede||"TIENDITA")!==sede||!Number.isFinite(a.cantidad)||a.cantidad<=0||
              usadas.has(id(a.vendidoId))){
              throw fallo(409,"Hay una entrega vinculada que no coincide con su factura.");
            }
            usadas.add(id(a.vendidoId));
            if(l.descontado){
              if(vendido.descuentaInventario===false||venta.estado!=="CONTADO"){
                throw fallo(409,"El descuento de inventario anterior requiere revisión.");
              }
            }else{
              const entrega=Array.isArray(vendido.entregasPedido)
                ?vendido.entregasPedido.find(x=>id(x._id)===id(a.entregaVentaId)):null;
              const fechaRegistro=entrega?.fecha?new Date(entrega.fecha):null;
              if(vendido.descuentaInventario!==false||!entrega||
                entrega.eventoEntrega!==e.clave||id(entrega.pedidoId)!==id(p._id)||
                cantidad(entrega.cantidad)!==cantidad(a.cantidad)||
                !Number.isFinite(fechaRegistro?.getTime())||fechaRegistro.toISOString().slice(0,10)!==e.fecha){
                throw fallo(409,"No se encontró el movimiento de inventario correspondiente a una entrega.");
              }
            }
            facturada=suma(facturada,a.cantidad);
          }
        }
        if(facturada>e.cantidad+0.000001)throw fallo(409,"La entrega tiene cantidades vinculadas de más.");
        if(cantidad(e.cantidad-facturada)>0){
          incidencias.push({
            motivo:`${numero}: entrega del ${e.fecha} pendiente de facturar (${cantidad(e.cantidad-facturada)}).`,
            pedidoId:id(p._id),
            productoId:e.productoId
          });
        }
      }
    }catch(error){
      if(!error.estado)throw error;
      incidencias.push({
        motivo:numero+": "+error.message,
        pedidoId:id(p._id)
      });
    }
  }
  return incidencias;
}
// =========================================================
// FACTURA EXISTENTE COMO ORIGEN DE UN PEDIDO NUEVO
// =========================================================
export async function opcionesFacturaOrigen(venta,sede,session=null,req=null){
  if(!venta||!["CONTADO","CREDITO"].includes(venta.estado)||(venta.sede||"TIENDITA")!==sede)
    throw fallo(409,"La factura no corresponde a una venta de esta sede.");
  const cliente=await Cliente.findOne({identificacion:venta.cliente})
    .select("_id identificacion nombreCompleto telefono direccion").session(session).lean();
  if(!cliente)throw fallo(409,"El cliente de la factura no está registrado.");
  const vendidos=await Vendidos.find({factura:venta.factura,...sedeCredito(sede)}).sort({_id:1}).session(session).lean();
  const vinculos=await coleccion().find(filtroVentaVinculos(venta._id),{session}).toArray();
  const usados=new Map(),porRenglon=new Map(vendidos.map(l=>[id(l._id),l]));
  for(const v of vinculos)for(const l of v.lineas||[]){
    const original=porRenglon.get(id(l.vendidoId));
    if(!original||id(original.productoId)!==id(l.productoId)||!Number.isFinite(l.cantidad)||l.cantidad<=0)
      throw fallo(409,"La factura tiene vinculaciones inconsistentes.");
    agregar(usados,id(l.vendidoId),l.cantidad);
  }
  const filas=[];
  for(const l of vendidos){
    const usado=usados.get(id(l._id))||0;
    const disponible=cantidad(l.cantidad-usado);
    if(!Number.isFinite(l.cantidad)||l.cantidad<=0||disponible<0)
      throw fallo(409,"La factura tiene cantidades inconsistentes.");
    const producto=await Producto.findOne({_id:l.productoId,...filtroSedeStock(sede)})
      .select("codigo descripcion medida disponibleParaPedidos categoriaPedido tipoFormularioPedido").session(session).lean();
    let motivo="";
    if(!disponible)motivo="Ya vinculado en su totalidad.";
    else if(!producto?.disponibleParaPedidos)motivo="No está habilitado para pedidos.";
    else if(l.loteId||l.presentacionProduccion||l.cantidadPresentaciones!=null||l.huevosUnidades!=null||l.fechaVentaHuevos||l.asignacionesHuevos?.length)
      motivo="Debe utilizar el control especial de huevos o pollos.";
    else if(l.entregasPedido?.length)motivo="La fila ya registra entregas físicas; requiere revisión.";
    else if(l.descuentaInventario!==false&&(venta.cierre==="S"||venta.estado!=="CONTADO"))
      motivo="Descuento histórico en factura cerrada o crédito: requiere revisión administrativa.";
    else if(l.descuentaInventario!==false&&req&&req.usuarioCaja?.rol!=="ADMINISTRADOR"&&new Date(venta.fecha).toISOString().slice(0,10)!==diaEntrega(new Date()))
      motivo="Descuento anticipado de otro día; requiere autorización administrativa.";
    else if(l.descuentaInventario!==false&&usado>0)motivo="La fila ya está parcialmente vinculada; requiere revisión administrativa.";
    else{
      try{await productoNormal(l.productoId,sede,session);}
      catch(error){if(!error.estado||error.estado>=500)throw error;motivo=error.message;}
    }
    filas.push({
      vendidoId:id(l._id),productoId:id(l.productoId),codigo:producto?.codigo,
      descripcion:producto?.descripcion||id(l.productoId),medida:producto?.medida||"",
      categoria:producto?.categoriaPedido,tipoFormulario:producto?.tipoFormularioPedido||"GENERAL",
      cantidad:l.cantidad,disponible,asignado:usado,precio:l.precio,descontado:l.descuentaInventario!==false,
      motivo
    });
  }
  return {ventaId:id(venta._id),factura:venta.factura,version:venta.__v||0,sede,cliente,filas};
}

export async function asociarFacturaOrigen({pedido,venta,origen,req,session}){
  const sede=entregaDirectaRubio(pedido)?"MONASTERIO":"TIENDITA";
  if(!session?.inTransaction())throw fallo(500,"Falta la transacción del pedido.");
  if(origen.confirmarPendiente!==true)throw fallo(400,"Confirme que los artículos seleccionados aún no han sido entregados.");
  if(id(venta._id)!==origen.ventaId||(venta.__v||0)!==origen.version)
    throw fallo(409,"La factura cambió. Consulte sus artículos nuevamente.");
  const opciones=await opcionesFacturaOrigen(venta,sede,session,req);
  if(id(pedido.clienteId)!==id(opciones.cliente._id))throw fallo(409,"El cliente debe coincidir con la factura.");
  if(!Array.isArray(origen.asignaciones)||!origen.asignaciones.length||origen.asignaciones.length>100)
    throw fallo(400,"Seleccione los artículos de la factura.");
  const solicitados=new Map(),seleccion=new Map(),vistos=new Set();
  const porId=new Map(opciones.filas.map(f=>[f.vendidoId,f]));
  const {solicitado}=cantidadesPedido(pedido);
  let alteraStock=false;
  for(const a of origen.asignaciones){
    const f=porId.get(a?.vendidoId),n=a?.cantidad;
    if(!f||f.motivo||vistos.has(a.vendidoId)||typeof n!=="number"||!Number.isSafeInteger(Math.round(n*1e6))||n<=0||cantidad(n)!==n||n>f.disponible)
      throw fallo(409,"Una cantidad seleccionada ya no está disponible o necesita revisión.");
    vistos.add(a.vendidoId);
    agregar(solicitados,f.productoId,n);
    if(f.descontado)alteraStock=true;
  }
  for(const [k,n] of solicitados)if(n>(solicitado.get(k)||0))throw fallo(409,"Las cantidades seleccionadas no corresponden a los artículos del pedido.");
  // Toda modificación del inventario histórico requiere un período y una caja abiertos.
  if(alteraStock){
    if(venta.cierre==="S")throw fallo(409,"La factura está cerrada.");
    await tocarDias([{fecha:venta.fecha,sede}],session);
    await comprobarPeriodoTrasladado(venta.fecha,sede,session);
    await comprobarAbierta(venta.fecha,sede,session);
  }
  const bloqueo=await Venta.collection.updateOne({_id:venta._id,...(venta.__v==null?{__v:{$exists:false}}:{__v:venta.__v})},{$inc:{__v:1}},{session});
  if(bloqueo.matchedCount!==1)throw fallo(409,"La factura cambió. Consulte nuevamente.");
  for(const a of origen.asignaciones){
    const f=porId.get(a.vendidoId),n=a.cantidad;
    if(!f.descontado){seleccion.set(a.vendidoId,n);continue;}
    const producto=await productoNormal(f.productoId,sede,session);
    // No modificar movimientos anteriores a una base de inventario posterior.
    const saldo=await saldoInventario(producto,sede,session);
    if(saldo.stockReal===null||(saldo.fechaBase&&saldo.fechaBase>venta.fecha))
      throw fallo(409,"Existe una base de inventario posterior o un saldo sin verificar. Requiere conciliación administrativa.");
    const lock=await Producto.updateOne({_id:producto._id},{$inc:{__v:1}},{session});
    if(lock.matchedCount!==1)throw fallo(409,"El producto cambió durante la operación.");
    const vendido=await Vendidos.findById(a.vendidoId).session(session);
    if(!vendido||vendido.descuentaInventario===false||vendido.entregasPedido?.length||vendido.cantidad!==f.cantidad)
      throw fallo(409,"El detalle de la factura cambió.");
    if(n===f.cantidad){
      vendido.descuentaInventario=false;
      await vendido.save({session});
      seleccion.set(a.vendidoId,n);
    }else{
      // Dividir sólo la fila sin vínculos, conservando el importe y la participación.
      const original=vendido.toObject();
      const total=Number(original.total),participacion=Number(original.montoParticipacion||0);
      if(!Number.isFinite(total)||!Number.isFinite(participacion)||total<0||participacion<0)
        throw fallo(409,"Importes históricos inválidos. Revise la factura.");
      const totalParte=total*n/f.cantidad;
      const participacionParte=Math.min(participacion,Math.round(participacion*n/f.cantidad*100)/100);
      const { _id,__v,updatedAt, ...copia }=original;
      vendido.cantidad=cantidad(f.cantidad-n);
      vendido.total=total-totalParte;
      vendido.montoParticipacion=participacion-participacionParte;
      await vendido.save({session});
      const parte=await new Vendidos({...copia,cantidad:n,total:totalParte,
        montoParticipacion:participacionParte,descuentaInventario:false}).save({session});
      seleccion.set(id(parte._id),n);
    }
  }
  await vincularVentaPedido({pedidoId:pedido._id,venta,req,session,nueva:true,seleccion});
}
