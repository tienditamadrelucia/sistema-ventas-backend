import express from "express";
import mongoose from "mongoose";
import {createHash} from "node:crypto";
import Preventa from "../models/Preventa.js";
import Producto from "../models/Producto.js";
import Cliente from "../models/Cliente.js";
import Pedido from "../models/Pedido.js";
import {autenticar,comprobarAcceso,fallo,responderFallo} from "../utils/controlCaja.js";
import {facturacionPedido} from "../utils/facturacionPedidos.js";
import {entregaDirectaRubio} from "../utils/controlPedidos.js";

const router=express.Router();
const sede="TIENDITA";
const esId=v=>typeof v==="string"&&/^[a-f\d]{24}$/i.test(v);
const hash=v=>createHash("sha256").update(v).digest("hex");
const norm=v=>String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim().replace(/\s+/g," ").toUpperCase();
const red=n=>Math.round(n*1e6)/1e6;
const persona=req=>({usuarioId:req.usuarioCaja._id,nombre:req.usuarioCaja.nombre||req.usuarioCaja.usuario});
const publico=p=>{const d=p.toObject?p.toObject():{...p};delete d.huella;return d;};
const filtroSede={$or:[{sede},{sede:{$exists:false}}]};
router.use(autenticar);
router.use((req,res,next)=>{
  try{comprobarAcceso(req,sede);next();}
  catch(e){return responderFallo(res,e);}
});

// ENVIAR PREVENTA A CAJA
router.post("/",async(req,res)=>{
  try{
    const b=req.body||{};
    if(b.sede!==sede)throw fallo(400,"Sede inválida.");
    if(typeof b.solicitudId!=="string"||!/^([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i.test(b.solicitudId))
      throw fallo(400,"Identificador de solicitud inválido.");
    if(typeof b.cliente!=="string"||!b.cliente.trim()||b.cliente.length>80)
      throw fallo(400,"Seleccione el cliente.");
    const identificacion=b.cliente.trim();
    const observaciones=b.observaciones??"";
    if(typeof observaciones!=="string"||observaciones.length>1000)
      throw fallo(400,"Observaciones inválidas.");
    if(!Array.isArray(b.articulos)||!b.articulos.length||b.articulos.length>100)
      throw fallo(400,"Agregue entre 1 y 100 artículos.");
    const pedidos=new Map();
    const datos=b.articulos.map(a=>{
      if(!a||!esId(a.productoId)||typeof a.cantidad!=="number"||!Number.isFinite(a.cantidad)||
        a.cantidad<=0||a.cantidad>100000||red(a.cantidad)!==a.cantidad||
        (a.pedidoId!=null&&!esId(a.pedidoId)))throw fallo(400,"Revise los productos, cantidades o pedidos.");
      const productoId=a.productoId.toLowerCase(),pedidoId=a.pedidoId?.toLowerCase()||null;
      if(pedidoId){
        if(!pedidos.has(pedidoId))pedidos.set(pedidoId,new Map());
        const m=pedidos.get(pedidoId);
        m.set(productoId,red((m.get(productoId)||0)+a.cantidad));
      }
      return {productoId,cantidad:a.cantidad,pedidoId};
    });
    const responsable=persona(req);
    const huella=hash(JSON.stringify({identificacion,observaciones,datos}));
    const _id=new mongoose.Types.ObjectId(hash("preventa:"+sede+":"+responsable.usuarioId+":"+b.solicitudId.toLowerCase()).slice(0,24));
    const repetida=async()=>{
      const p=await Preventa.findOne({_id,sede,"preparadaPor.usuarioId":responsable.usuarioId}).select("+huella").lean();
      if(p&&p.huella!==huella)throw fallo(409,"Esta solicitud ya fue utilizada con otros datos.");
      return p;
    };
    const existente=await repetida();
    if(existente)return res.json({ok:true,repetida:true,preventa:publico(existente)});
    const clientes=await Cliente.find({identificacion}).select("nombreCompleto identificacion").limit(2).lean();
    if(clientes.length!==1)throw fallo(409,"Seleccione un cliente registrado y único.");
    const cliente=clientes[0];
    const productos=await Producto.find({_id:{$in:datos.map(a=>a.productoId)},...filtroSede})
      .select("codigo descripcion medida venta").lean();
    const porId=new Map(productos.map(p=>[String(p._id),p]));
    for(const [id,cantidades] of pedidos){
      const pedido=await Pedido.findById(id).lean();
      if(!pedido||pedido.estado==="CANCELADO"||entregaDirectaRubio(pedido))
        throw fallo(409,"El pedido no está disponible para facturación en Tiendita.");
      const coincide=pedido.clienteId?String(pedido.clienteId)===String(cliente._id):norm(pedido.cliente)===norm(cliente.nombreCompleto);
      if(!coincide)throw fallo(409,"El cliente no coincide con el pedido "+pedido.numero+".");
      const f=await facturacionPedido(pedido);
      const disponibles=new Map(f.pendientesFacturar.map(a=>[String(a.productoId),a.cantidad]));
      for(const [productoId,cantidad] of cantidades)
        if(cantidad>(disponibles.get(productoId)||0)+0.000001)
          throw fallo(409,"La cantidad supera lo pendiente de facturar del pedido "+pedido.numero+".");
    }
    const articulos=datos.map(a=>{
      const p=porId.get(a.productoId);
      if(!p||typeof p.venta!=="number"||!Number.isFinite(p.venta)||p.venta<0)
        throw fallo(409,"Hay un producto sin precio válido o perteneciente a otra sede.");
      return {...a,codigo:p.codigo,descripcion:p.descripcion,medida:p.medida,precio:p.venta,total:a.cantidad*p.venta};
    });
    const total=articulos.reduce((s,a)=>s+a.total,0);
    if(!Number.isFinite(total)||total<=0)throw fallo(400,"El total debe ser mayor que cero.");
    try{
      const p=await Preventa.create({_id,numero:"PRE-"+String(_id).slice(-12).toUpperCase(),sede,cliente:identificacion,
        nombreCliente:cliente.nombreCompleto||identificacion,articulos,total,observaciones,preparadaPor:responsable,huella});
      return res.status(201).json({ok:true,preventa:publico(p)});
    }catch(e){
      if(e.code!==11000)throw e;
      const p=await repetida();
      if(!p)throw e;
      return res.json({ok:true,repetida:true,preventa:publico(p)});
    }
  }catch(e){return responderFallo(res,e);}
});

// CONSULTAR PREVENTAS
router.get("/",async(req,res)=>{
  try{
    const estado=req.query.estado||"PENDIENTE";
    if(!["PENDIENTE","FACTURADA","ANULADA","TODOS"].includes(estado))throw fallo(400,"Estado inválido.");
    const pagina=Number(req.query.pagina||1);
    if(!Number.isSafeInteger(pagina)||pagina<1||pagina>10000)throw fallo(400,"Página inválida.");
    const filtro={sede,...(estado==="TODOS"?{}:{estado})};
    const [preventas,total]=await Promise.all([
      Preventa.find(filtro).sort({createdAt:-1,_id:-1}).skip((pagina-1)*50).limit(50)
        .select("-articulos").lean(),
      Preventa.countDocuments(filtro)
    ]);
    return res.json({ok:true,preventas,total,pagina,paginas:Math.max(1,Math.ceil(total/50))});
  }catch(e){return responderFallo(res,e);}
});

router.get("/:id",async(req,res)=>{
  try{
    if(!esId(req.params.id))throw fallo(400,"Preventa inválida.");
    const preventa=await Preventa.findOne({_id:req.params.id,sede}).lean();
    if(!preventa)throw fallo(404,"Preventa no encontrada.");
    return res.json({ok:true,preventa});
  }catch(e){return responderFallo(res,e);}
});

// ANULAR SIN ELIMINAR EL HISTORIAL
router.post("/:id/anular",async(req,res)=>{
  try{
    const {version,motivo}=req.body||{};
    if(!esId(req.params.id)||!Number.isSafeInteger(version)||version<0||
      typeof motivo!=="string"||!motivo.trim()||motivo.length>1000)
      throw fallo(400,"Indique el motivo de anulación y consulte la preventa nuevamente.");
    const preventa=await Preventa.findOneAndUpdate({_id:req.params.id,sede,estado:"PENDIENTE",version},
      {$set:{estado:"ANULADA",motivoAnulacion:motivo.trim(),anuladaPor:persona(req),fechaAnulacion:new Date()},$inc:{version:1}},
      {new:true,runValidators:true}).lean();
    if(!preventa)throw fallo(409,"La preventa ya cambió de estado. Actualice la lista.");
    return res.json({ok:true,preventa});
  }catch(e){return responderFallo(res,e);}
});
export default router;
