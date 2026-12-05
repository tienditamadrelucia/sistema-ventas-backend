
import express from "express";
import mongoose from "mongoose";
import Inventario from "../models/dbInventario.js";
import Producto from "../models/Producto.js";
import {inventarioConApertura,reporteInventarioConApertura,stockRealConApertura} from "../controllers/inventarioConApertura.js";
import {autenticar,comprobarAcceso,protegerEscrituras,fallo,validarSede,comprobarPeriodoTrasladado} from "../utils/controlCaja.js";
import {traducirErrorTransaccion} from "../utils/transaccionCaja.js";
import {saldoInventario} from "../utils/saldoInventario.js";
const router=express.Router();
const filtroSede=sede=>sede==="MONASTERIO"?{sede}:{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
function validarFecha(fecha){
  if(typeof fecha!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(fecha))throw fallo(400,"Fecha inválida.");
  const dia=new Date(`${fecha}T00:00:00.000Z`);
  if(!Number.isFinite(dia.getTime())||dia.toISOString().slice(0,10)!==fecha)throw fallo(400,"Fecha inválida.");
  return fecha;
}
function finFecha(fecha){
  validarFecha(fecha);
  return new Date(new Date(`${fecha}T00:00:00.000Z`).getTime()+86400000);
}
function cantidadFisica(valor){
  if(valor===null||valor===undefined||(typeof valor==="string"&&valor.trim()===""))return "";
  if(typeof valor!=="number"&&(typeof valor!=="string"||!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(valor.trim())))throw fallo(400,"Cantidad física inválida.");
  const cantidad=Number(String(valor).replace(",","."));
  if(!Number.isFinite(cantidad)||cantidad<0)throw fallo(400,"La cantidad física debe ser mayor o igual a cero.");
  return cantidad;
}
function responderError(res,error){
  console.error("Error inventario:",error);
  const traducido=traducirErrorTransaccion(error);
  const mensaje=traducido.estado?traducido.message:"No se pudo completar la operación de inventario.";
  return res.status(traducido.estado||500).json({ok:false,error:mensaje,mensaje});
}
function accesoConsulta(req,res,next){
  try{
    comprobarAcceso(req,req.query.sede||"TIENDITA");
    next();
  }catch(error){return responderError(res,error);}
}
function administrador(req){
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR")throw fallo(403,"Esta operación está reservada al administrador.");
}
function alcanceGuardado(req){
  const {fecha,sede}=req.body;
  validarFecha(fecha);
  validarSede(sede);
  return [{fecha,sede}];
}
function filtroToma(fecha,categoria,sede){
  validarFecha(fecha);
  validarSede(sede);
  if(typeof categoria!=="string"||!categoria.trim())throw fallo(400,"Seleccione una categoría.");
  return {fecha,categoria,...filtroSede(sede)};
}
async function comprobarEditable(filtro,session){
  if(await Inventario.exists({...filtro,cierre:"S"}).session(session))throw fallo(423,"Esta toma de inventario está cerrada.");
  if(await Inventario.exists({...filtro,estado:"FINALIZADO"}).session(session))throw fallo(423,"Inventario finalizado. Solicite al administrador que lo reabra.");
}
async function alcanceRegistro(req){
  if(!mongoose.isValidObjectId(req.params.id))throw fallo(400,"Identificador inválido.");
  const registro=await Inventario.findById(req.params.id).session(req.cajaMongo);
  if(!registro)throw fallo(404,"Toma de inventario no encontrada.");
  req.registroInventario=registro;
  return [{fecha:registro.fecha,sede:registro.sede||"TIENDITA"}];
}
async function existenciaServidor(producto,sede,fecha,session){
  const saldo=await saldoInventario(producto,sede,session,{hasta:finFecha(fecha)});
  if(typeof saldo.stockReal!=="number"||!Number.isFinite(saldo.stockReal))throw fallo(409,`Existencia sin confirmar: ${producto.descripcion}. ${(saldo.incidencias||[]).join(" ")}`);
  return saldo.stockReal;
}
async function auditarInventario(req,accion,datos){
  await mongoose.connection.db.collection("historialInventario").insertOne({
    ...datos,
    accion,
    usuarioId:req.usuarioCaja._id,
    rol:req.usuarioCaja.rol,
    fechaHora:new Date()
  },{session:req.cajaMongo});
}
router.get("/",autenticar,accesoConsulta,inventarioConApertura);
router.get("/reporte",autenticar,accesoConsulta,reporteInventarioConApertura);
router.get("/stock-real/:codigo",autenticar,accesoConsulta,stockRealConApertura);
// CONSULTAR ESTADO
router.get("/estado",autenticar,accesoConsulta,async(req,res)=>{
  try{
    const {fecha,categoria}=req.query;
    const sede=req.query.sede||"TIENDITA";
    const filtro=filtroToma(fecha,categoria,sede);
    const registros=await Inventario.find(filtro).select("estado cierre finalizadoPor fechaFinalizacion stockFisico").lean();
    let bloqueado=false;
    let motivo="";
    try{
      await comprobarPeriodoTrasladado(fecha,sede,undefined);
    }catch(error){
      if(error.estado!==423)throw error;
      bloqueado=true;
      motivo=error.message;
    }
    let estado="NUEVO";
    if(registros.length){
      estado=registros.some(r=>r.estado==="FINALIZADO")?"FINALIZADO":registros.every(r=>r.estado==="EN_PROCESO")?"EN_PROCESO":"PENDIENTE_REVISION";
    }
    if(bloqueado||registros.some(r=>r.cierre==="S"))estado="CERRADO";
    const finalizado=registros.find(r=>r.estado==="FINALIZADO");
    return res.json({ok:true,estado,motivo,finalizadoPor:finalizado?.finalizadoPor||null,fechaFinalizacion:finalizado?.fechaFinalizacion||null});
  }catch(error){return responderError(res,error);}
});
// BUSCAR TOMA GUARDADA
router.get("/buscar",autenticar,accesoConsulta,async(req,res)=>{
  try{
    const {fecha,categoria}=req.query;
    const sede=req.query.sede||"TIENDITA";
    const filtro=filtroToma(fecha,categoria,sede);
    const inventario=await Inventario.find(filtro).lean();
    if(!inventario.length)return res.json([]);
    const ids=inventario.map(i=>String(i.productoId)).filter(id=>mongoose.isValidObjectId(id));
    const productos=await Producto.find({_id:{$in:ids},...filtroSede(sede)}).lean();
    const mapa=new Map(productos.map(p=>[String(p._id),p]));
    const resultado=inventario.map(item=>{
      const prod=mapa.get(String(item.productoId));
      return {_id:item._id,productoId:String(item.productoId),codigo:prod?.codigo??"",descripcion:prod?.descripcion||"",foto:prod?.foto||"",stockReal:item.stockReal,stockFisico:item.stockFisico??"",observacion:item.observacion||"",estado:item.estado||"PENDIENTE_REVISION",finalizadoPor:item.finalizadoPor||null,fechaFinalizacion:item.fechaFinalizacion||null,cierre:item.cierre||"N"};
    });
    resultado.sort((a,b)=>String(a.codigo).localeCompare(String(b.codigo),"es",{numeric:true}));
    return res.json(resultado);
  }catch(error){return responderError(res,error);}
});
// GUARDAR AVANCE O FINALIZAR
router.post("/guardar",protegerEscrituras(alcanceGuardado,{permitirVerificada:true}),async(req,res)=>{
  try{
    const {fecha,categoria,items,sede,parcial=false}=req.body;
    const session=req.cajaMongo;
    const filtro=filtroToma(fecha,categoria,sede);
    if(typeof parcial!=="boolean")throw fallo(400,"Tipo de guardado inválido.");
    if(!Array.isArray(items)||!items.length)throw fallo(400,"No hay productos para guardar.");
    await comprobarEditable(filtro,session);
    const productos=await Producto.find({categoria,...filtroSede(sede)}).session(session).lean();
    const mapa=new Map(productos.map(p=>[String(p._id),p]));
    const registrados=new Set();
    const anteriores=await Inventario.find(filtro).session(session).lean();
    const mapaAnterior=new Map();
    for(const anterior of anteriores){
      const id=String(anterior.productoId);
      if(mapaAnterior.has(id))throw fallo(409,"Existen registros duplicados en esta toma. Requiere revisión.");
      if(!mapa.has(id))throw fallo(409,"La toma contiene productos que no coinciden con el catálogo actual.");
      mapaAnterior.set(id,anterior);
    }
    let pendientes=0;
    const estado=parcial?"EN_PROCESO":"FINALIZADO";
    const fechaFinalizacion=parcial?null:new Date();
    const finalizadoPor=parcial?null:req.usuarioCaja._id;
    const nuevos=[];
    for(const item of items){
      if(!item||typeof item!=="object")throw fallo(400,"Registro inválido.");
      const id=String(item.productoId||"");
      const producto=mapa.get(id);
      if(!producto)throw fallo(400,"Producto inválido para esta categoría o sede.");
      if(registrados.has(id))throw fallo(400,`Producto repetido: ${producto.descripcion}`);
      registrados.add(id);
      let stockFisico;
      try{stockFisico=cantidadFisica(item.stockFisico);}
      catch{throw fallo(400,`Cantidad física inválida: ${producto.descripcion}`);}
      if(stockFisico==="")pendientes++;
      nuevos.push({fecha,categoria,sede,productoId:id,stockFisico,observacion:String(item.observacion||""),estado,finalizadoPor,fechaFinalizacion,cierre:"N"});
    }
    if(registrados.size!==productos.length)throw fallo(400,"La lista de productos está incompleta. Consulte nuevamente la categoría.");
    if(!parcial&&pendientes>0)throw fallo(400,`Faltan ${pendientes} productos por contar. Registre 0 cuando no haya existencia.`);
    for(const item of nuevos){
      const anterior=mapaAnterior.get(item.productoId);
      const producto=mapa.get(item.productoId);
      item.stockReal=anterior?anterior.stockReal:await existenciaServidor(producto,sede,fecha,session);
      if(typeof item.stockReal!=="number"||!Number.isFinite(item.stockReal))throw fallo(409,`Stock del sistema inválido: ${producto.descripcion}`);
    }
    const operaciones=nuevos.map(item=>{
      const anterior=mapaAnterior.get(item.productoId);
      return anterior?{updateOne:{filter:{_id:anterior._id},update:{$set:item}}}:{insertOne:{document:item}};
    });
    await Inventario.bulkWrite(operaciones,{session});
    if(!parcial){
      await auditarInventario(req,"FINALIZACION",{fechaToma:new Date(`${fecha}T00:00:00.000Z`),sede,categoria,totalProductos:nuevos.length,pendientes:0});
    }
    return res.json({ok:true,parcial,pendientes,estado,fechaFinalizacion,mensaje:parcial?`Avance guardado. Pendientes: ${pendientes}`:"Inventario finalizado correctamente."});
  }catch(error){return responderError(res,error);}
});
// REABRIR INVENTARIO
router.post("/reabrir",protegerEscrituras(alcanceGuardado,{permitirVerificada:true}),async(req,res)=>{
  try{
    administrador(req);
    const {fecha,categoria,sede}=req.body;
    const session=req.cajaMongo;
    const filtro=filtroToma(fecha,categoria,sede);
    if(await Inventario.exists({...filtro,cierre:"S"}).session(session))throw fallo(423,"No se puede reabrir una toma de un mes cerrado.");
    const anterior=await Inventario.findOne({...filtro,estado:"FINALIZADO"}).session(session).lean();
    if(!anterior)throw fallo(409,"No existe una toma finalizada para reabrir.");
    const resultado=await Inventario.updateMany(filtro,{$set:{estado:"EN_PROCESO",finalizadoPor:null,fechaFinalizacion:null}},{session});
    await auditarInventario(req,"REAPERTURA",{fechaToma:new Date(`${fecha}T00:00:00.000Z`),sede,categoria,totalProductos:resultado.matchedCount,finalizadoPorAnterior:anterior.finalizadoPor||null,fechaFinalizacionAnterior:anterior.fechaFinalizacion||null});
    return res.json({ok:true,estado:"EN_PROCESO",mensaje:"Inventario reabierto correctamente."});
  }catch(error){return responderError(res,error);}
});
// REGISTRO INDIVIDUAL
router.post("/",protegerEscrituras(alcanceGuardado,{permitirVerificada:true}),async(req,res)=>{
  try{
    const {fecha,productoId,stockFisico,observacion,sede}=req.body;
    const session=req.cajaMongo;
    if(!mongoose.isValidObjectId(productoId))throw fallo(400,"Producto inválido.");
    const producto=await Producto.findOne({_id:productoId,...filtroSede(sede)}).session(session).lean();
    if(!producto)throw fallo(404,"Producto no encontrado en esta sede.");
    const filtro=filtroToma(fecha,producto.categoria,sede);
    await comprobarEditable(filtro,session);
    const cantidad=cantidadFisica(stockFisico);
    if(cantidad==="")throw fallo(400,"Registre la cantidad física, incluyendo cero.");
    if(await Inventario.exists({fecha,productoId:String(productoId),...filtroSede(sede)}).session(session))throw fallo(409,"Ya existe una toma para este producto y fecha.");
    const existencia=await existenciaServidor(producto,sede,fecha,session);
    const [registro]=await Inventario.create([{fecha,sede,categoria:producto.categoria,productoId:String(productoId),stockReal:existencia,stockFisico:cantidad,observacion:String(observacion||""),estado:"EN_PROCESO",cierre:"N"}],{session});
    return res.json({ok:true,registro});
  }catch(error){return responderError(res,error);}
});
// EDITAR REGISTRO INDIVIDUAL
router.put("/:id",protegerEscrituras(alcanceRegistro,{permitirVerificada:true}),async(req,res)=>{
  try{
    const registro=req.registroInventario;
    const fecha=registro.fecha.toISOString().slice(0,10);
    const filtro=filtroToma(fecha,registro.categoria,registro.sede||"TIENDITA");
    await comprobarEditable(filtro,req.cajaMongo);
    const cantidad=cantidadFisica(req.body.stockFisico);
    if(cantidad==="")throw fallo(400,"Registre la cantidad física, incluyendo cero.");
    registro.stockFisico=cantidad;
    registro.observacion=String(req.body.observacion||"");
    registro.estado="EN_PROCESO";
    await registro.save({session:req.cajaMongo});
    return res.json({ok:true,registro});
  }catch(error){return responderError(res,error);}
});
// ELIMINAR REGISTRO INDIVIDUAL
router.delete("/:id",protegerEscrituras(alcanceRegistro,{permitirVerificada:true}),async(req,res)=>{
  try{
    administrador(req);
    const registro=req.registroInventario;
    const fecha=registro.fecha.toISOString().slice(0,10);
    const filtro=filtroToma(fecha,registro.categoria,registro.sede||"TIENDITA");
    await comprobarEditable(filtro,req.cajaMongo);
    await auditarInventario(req,"ELIMINACION",{fechaToma:registro.fecha,sede:registro.sede||"TIENDITA",categoria:registro.categoria,registro:registro.toObject()});
    await Inventario.deleteOne({_id:registro._id},{session:req.cajaMongo});
    return res.json({ok:true,mensaje:"Toma eliminada correctamente."});
  }catch(error){return responderError(res,error);}
});
export default router;
