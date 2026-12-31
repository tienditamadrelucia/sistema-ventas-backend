import mongoose from "mongoose";
import {createHash} from "node:crypto";
import Preventa from "../models/Preventa.js";
import Ventas from "../models/dbVentas.js";
import {comprobarAcceso,fallo,responderFallo} from "./controlCaja.js";

const esId=v=>typeof v==="string"&&/^[a-f\d]{24}$/i.test(v);
const esOperacion=v=>typeof v==="string"&&/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(v);
const hash=v=>createHash("sha256").update(v).digest("hex");
const id=v=>String(v??"").toLowerCase();
const micro=v=>Math.round(v*1e6);

// La firma no depende del orden de las propiedades del JSON.
function canon(v){
  if(Array.isArray(v))return v.map(canon);
  if(v&&typeof v==="object"){
    return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])]));
  }
  return v;
}
function firma(body){return hash(JSON.stringify(canon(body)));}

// =========================================================
// CONSERVAR LAS VINCULACIONES CON PEDIDOS
// =========================================================
function cantidadesPedidos(items,pedidoGeneral=null){
  if(!Array.isArray(items)||!items.length||items.length>1000){
    throw fallo(400,"La factura debe contener artículos.");
  }
  if(pedidoGeneral!=null&&!esId(pedidoGeneral))throw fallo(400,"Pedido inválido.");
  const pedidos=new Set(),cantidades=new Map();
  for(const item of items){
    if(!item||!esId(id(item.productoId)))throw fallo(400,"Producto inválido.");
    const p=item.pedidoId??pedidoGeneral;
    if(p==null)continue;
    if(!esId(id(p))||(pedidoGeneral!=null&&id(p)!==id(pedidoGeneral))){
      throw fallo(400,"Pedido inválido en un artículo.");
    }
    const q=item.cantidad,n=micro(q);
    if(typeof q!=="number"||!Number.isFinite(q)||!Number.isSafeInteger(n)||n<=0||
      Math.abs(q-n/1e6)>1e-9)throw fallo(400,"Revise la cantidad del pedido.");
    pedidos.add(id(p));
    const k=id(p)+":"+id(item.productoId);
    const sum=(cantidades.get(k)||0)+n;
    if(!Number.isSafeInteger(sum))throw fallo(400,"Cantidad de pedido inválida.");
    cantidades.set(k,sum);
  }
  return {pedidos,cantidades};
}
async function comprobarVinculos(ventaId,esperadas,session){
  const docs=await mongoose.connection.db.collection("vinculosPedidosVentas")
    .find({$or:[{ventaId},{_id:ventaId}]},{session}).toArray();
  const reales=new Map();
  for(const v of docs){
    for(const l of v.lineas||[]){
      const k=id(v.pedidoId)+":"+id(l.productoId);
      const n=micro(l.cantidad);
      if(!Number.isFinite(l.cantidad)||!Number.isSafeInteger(n)||n<=0){
        throw fallo(409,"Hay cantidades vinculadas que requieren revisión.");
      }
      reales.set(k,(reales.get(k)||0)+n);
    }
  }
  if(reales.size!==esperadas.size||[...esperadas].some(([k,n])=>reales.get(k)!==n)){
    throw fallo(409,"No se conservaron todos los artículos de los pedidos. No se guardó la factura.");
  }
}

// =========================================================
// EJECUTAR EL CONTROLADOR ORIGINAL SIN RESPONDER AÚN
// =========================================================
async function ejecutarGuardado(guardar,req,res){
  // protegerEscrituras ya retiene res.json hasta terminar la transacción.
  // Retenemos aquí el resultado del controlador para completar la preventa
  // ANTES de entregar el resultado al middleware de caja.
  const jsonCaja=res.json;
  let respuesta=null;
  try{
    res.json=function(datos){
      if(respuesta)throw fallo(500,"El guardado emitió más de una respuesta.");
      respuesta={estado:res.statusCode,datos};
      return this;
    };
    await guardar(req,res);
  }finally{
    res.json=jsonCaja;
  }
  if(!respuesta)throw fallo(500,"La venta no devolvió una confirmación.");
  return respuesta;
}

// =========================================================
// GUARDAR VENTA CON PREVENTA OPCIONAL
// =========================================================
export function envolverVentaConPreventa(guardar){
  return async(req,res)=>{
    const b=req.body||{};
    // Las facturas normales y sus correcciones conservan el flujo anterior.
    if(b.preventaId==null&&b.versionPreventa==null){
      return guardar(req,res);
    }
    try{
      const session=req.cajaMongo;
      if(!session?.inTransaction())throw fallo(500,"Falta la transacción de caja.");
      comprobarAcceso(req,"TIENDITA");
      if(b.venta?.sede!=="TIENDITA"||b.ventaId!=null){
        throw fallo(400,"Una preventa debe convertirse en una factura nueva de Tiendita.");
      }
      if(!esId(b.preventaId)||!Number.isSafeInteger(b.versionPreventa)||b.versionPreventa<0||
        !esOperacion(b.operacionId)){
        throw fallo(400,"Identificación o versión de preventa inválida.");
      }
      const usuario=req.usuarioCaja;
      const huella=firma(b);
      const preventa=await Preventa.findOne({_id:b.preventaId,sede:"TIENDITA"})
        .select("+huellaFacturacion").session(session).lean();
      if(!preventa)throw fallo(404,"Preventa no encontrada.");

      // RECONOCER EL MISMO ENVÍO SI SE PERDIÓ LA RESPUESTA
      if(preventa.estado==="FACTURADA"){
        if(id(preventa.facturadaPor?.usuarioId)!==id(usuario._id)||
          preventa.operacionIdFacturacion!==b.operacionId||
          preventa.huellaFacturacion!==huella){
          throw fallo(409,"Esta preventa ya fue facturada"+(preventa.factura?" en la factura "+preventa.factura:"")+".");
        }
        const venta=await Ventas.collection.findOne({_id:preventa.ventaId,sede:"TIENDITA"},{session});
        if(!venta||venta.factura!==preventa.factura){
          throw fallo(409,"La factura asociada requiere revisión administrativa.");
        }
        return res.json({
          ok:true,repetida:true,factura:venta.factura,idVenta:venta._id,
          versionVenta:venta.__v||0,advertencias:venta.ultimaOperacionAlertas||[],
          preventaId:preventa._id,numeroPreventa:preventa.numero,
          versionPreventa:preventa.version,estadoPreventa:"FACTURADA"
        });
      }
      if(preventa.estado!=="PENDIENTE"||preventa.version!==b.versionPreventa){
        throw fallo(409,"La preventa cambió. Actualice la lista antes de facturar.");
      }
      if(b.venta.cliente!==preventa.cliente){
        throw fallo(409,"El cliente no coincide con la preventa. Revise la venta.");
      }

      const originales=cantidadesPedidos(preventa.articulos);
      const finales=cantidadesPedidos(b.items,b.pedidoId??null);
      if(originales.pedidos.size!==finales.pedidos.size||
        [...originales.pedidos].some(p=>!finales.pedidos.has(p))){
        throw fallo(409,"No quite ni cambie los pedidos asociados a esta preventa. Si es necesario, anúlela y prepare otra.");
      }

      // Usar el mismo identificador determinista del controlador original.
      const nuevaId=new mongoose.Types.ObjectId(hash(usuario._id+":"+b.operacionId).slice(0,24));
      const previa=await Ventas.collection.findOne({_id:nuevaId},{session});
      if(previa)throw fallo(409,"La operación ya corresponde a otra factura. Consulte antes de continuar.");

      // BLOQUEAR LA PREVENTA DENTRO DE LA MISMA TRANSACCIÓN
      // Si el pago o la venta falla, el cambio se revierte automáticamente.
      const reservado=await Preventa.findOneAndUpdate({
        _id:preventa._id,sede:"TIENDITA",estado:"PENDIENTE",version:b.versionPreventa
      },{
        $set:{
          estado:"FACTURADA",
          facturadaPor:{usuarioId:usuario._id,nombre:usuario.nombre||usuario.usuario},
          operacionIdFacturacion:b.operacionId,huellaFacturacion:huella
        },
        $inc:{version:1}
      },{new:true,runValidators:true,session}).lean();
      if(!reservado)throw fallo(409,"Otra persona modificó la preventa. Actualice la lista.");

      // REUTILIZAR LA VENTA EXISTENTE, SUS VALIDACIONES Y SU CAJA
      const respuesta=await ejecutarGuardado(guardar,req,res);
      if(respuesta.estado>=400){
        return res.status(respuesta.estado).json(respuesta.datos);
      }
      const d=respuesta.datos;
      if(d?.ok!==true||d.repetida===true||id(d.idVenta)!==id(nuevaId)||
        !Number.isSafeInteger(d.factura)||d.factura<=0){
        throw fallo(409,"No se pudo confirmar la nueva factura de la preventa.");
      }
      const venta=await Ventas.collection.findOne({
        _id:nuevaId,sede:"TIENDITA",factura:d.factura,
        ultimaOperacionId:b.operacionId,ultimaOperacionUsuario:usuario._id
      },{session});
      if(!venta)throw fallo(409,"La factura no se pudo comprobar.");
      await comprobarVinculos(nuevaId,finales.cantidades,session);

      // CONFIRMAR LA VINCULACIÓN ANTES DE CONFIRMAR LA TRANSACCIÓN
      const final=await Preventa.updateOne({
        _id:preventa._id,estado:"FACTURADA",version:reservado.version,
        operacionIdFacturacion:b.operacionId
      },{
        $set:{ventaId:nuevaId,factura:d.factura,fechaFacturacion:new Date()}
      },{session,runValidators:true});
      if(final.matchedCount!==1)throw fallo(409,"No se pudo vincular la preventa con su factura.");
      return res.status(respuesta.estado).json({
        ...d,preventaId:preventa._id,numeroPreventa:preventa.numero,
        versionPreventa:reservado.version,estadoPreventa:"FACTURADA"
      });
    }catch(e){
      if(e.code===112||e.code===11000||e.code===251||e.hasErrorLabel?.("TransientTransactionError")){
        return responderFallo(res,fallo(409,"Hubo otra operación simultánea. Consulte la preventa antes de volver a facturar."));
      }
      return responderFallo(res,e);
    }
  };
}
