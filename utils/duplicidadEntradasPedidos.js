import Entrada from "../models/Entrada.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import {fallo} from "./controlCaja.js";

const MOTIVO="PRODUCCIÓN DEL MONASTERIO";
const MOTIVOS_MANUALES=[MOTIVO,"REPOSICIÓN"];
const SEDE="TIENDITA";

function rangoFecha(fecha){
  const valor=fecha instanceof Date?fecha.toISOString().slice(0,10):String(fecha);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(valor)){
    throw fallo(400,"Fecha de entrada inválida.");
  }
  const desde=new Date(`${valor}T00:00:00.000Z`);
  if(!Number.isFinite(desde.getTime())||desde.toISOString().slice(0,10)!==valor){
    throw fallo(400,"Fecha de entrada inválida.");
  }
  const hasta=new Date(desde);
  hasta.setUTCDate(hasta.getUTCDate()+1);
  return {$gte:desde,$lt:hasta};
}

function cantidadIgual(a,b){
  return Math.abs(Number(a)-Number(b))<=0.0000001;
}

// =========================================================
// BUSCAR POSIBLES DUPLICIDADES
// =========================================================
export async function buscarDuplicidadEntradaPedido({
  sede,fecha,productoId,cantidad,motivo=MOTIVO,
  origen,excluirEntradaId,session
}){
  if(sede!==SEDE||!MOTIVOS_MANUALES.includes(motivo))return [];
  if(!["MANUAL","PEDIDO"].includes(origen)){
    throw fallo(400,"Origen de entrada inválido.");
  }
  if(origen==="PEDIDO"&&motivo!==MOTIVO)return [];
  if(!productoId||!Number.isFinite(cantidad)||cantidad<=0){
    throw fallo(400,"Producto o cantidad inválidos.");
  }
  const filtro={
    sede:SEDE,
    fecha:rangoFecha(fecha),
    productoId,
    observacion:origen==="PEDIDO"?{$in:MOTIVOS_MANUALES}:MOTIVO,
    gastoId:null,
    loteId:null,
    produccionId:null,
    envioId:null,
    conciliacionHuevosId:null,
    movimientoHuevosId:null,
    grupoGallinasId:null,
    huevosUnidades:{$exists:false}
  };
  if(excluirEntradaId)filtro._id={$ne:excluirEntradaId};
  if(origen==="PEDIDO"){
    filtro.pedidoId=null;
    filtro.despachoPedidoId=null;
    filtro.articuloPedidoId=null;
  }else{
    filtro.pedidoId={$type:"objectId"};
    filtro.despachoPedidoId={$type:"objectId"};
    filtro.articuloPedidoId={$type:"objectId"};
  }
  const entradas=await Entrada.find(filtro)
    .select("_id fecha codigo productoId cantidad observacion cierre pedidoId despachoPedidoId articuloPedidoId numeroPedido numeroDespachoPedido")
    .sort({createdAt:1,_id:1})
    .session(session||null).lean();
  if(!entradas.length)return [];
  const documentos=await DocumentoInventario.find({
    tipo:"ENTRADA",
    sede:SEDE,
    "detalles.entradaId":{$in:entradas.map(e=>e._id)}
  }).select("referencia estado cierre detalles.entradaId")
    .session(session||null).lean();
  const porEntrada=new Map();
  for(const documento of documentos){
    for(const detalle of documento.detalles){
      if(!detalle.entradaId)continue;
      const clave=String(detalle.entradaId);
      const lista=porEntrada.get(clave)||[];
      lista.push(documento);
      porEntrada.set(clave,lista);
    }
  }
  return entradas.map(entrada=>{
    const documentosEntrada=porEntrada.get(String(entrada._id))||[];
    const documento=documentosEntrada.length===1?documentosEntrada[0]:null;
    const coincide=cantidadIgual(entrada.cantidad,cantidad);
    const cerrada=entrada.cierre==="S"||documentosEntrada.some(d=>d.cierre==="S");
    const verificada=documentosEntrada.some(d=>d.estado==="VERIFICADO");
    return {
      entradaId:String(entrada._id),
      documentoId:documento?String(documento._id):null,
      referencia:documento?.referencia||null,
      estado:documento?.estado||null,
      fecha:entrada.fecha,
      productoId:String(entrada.productoId),
      codigo:entrada.codigo,
      motivoEntrada:entrada.observacion,
      cantidadRegistrada:entrada.cantidad,
      cantidadSolicitada:cantidad,
      coincideCantidad:coincide,
      numeroPedido:entrada.numeroPedido||null,
      numeroDespachoPedido:entrada.numeroDespachoPedido||null,
      pedidoId:entrada.pedidoId?String(entrada.pedidoId):null,
      despachoPedidoId:entrada.despachoPedidoId?String(entrada.despachoPedidoId):null,
      cerrada,
      verificada,
      candidataVinculacion:origen==="PEDIDO"&&entrada.observacion===MOTIVO&&coincide&&!cerrada&&!verificada&&documento?.estado==="PENDIENTE"
    };
  });
}

// =========================================================
// GENERAR ADVERTENCIA DE DUPLICIDAD
// =========================================================
export function advertirDuplicidadEntradaPedido(coincidencias){
  if(!coincidencias.length)return;
  const error=fallo(409,
    "POSIBLE ENTRADA DUPLICADA. Este producto tiene una entrada previa que podría corresponder al mismo pedido. Solicite la revisión de la administradora."
  );
  error.codigo="POSIBLE_DUPLICIDAD_PEDIDO";
  error.coincidencias=coincidencias;
  throw error;
}

// =========================================================
// COMPROBAR AUTORIZACIÓN ADMINISTRATIVA
// =========================================================
export function autorizarDuplicidadEntradaPedido(req,autorizacion){
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
    throw fallo(403,"Solamente la administradora puede autorizar esta operación.");
  }
  if(autorizacion?.confirmar!==true){
    throw fallo(400,"Debe confirmar la operación.");
  }
  const motivo=typeof autorizacion.motivo==="string"?autorizacion.motivo.trim():"";
  if(!motivo||motivo.length>500){
    throw fallo(400,"Indique un motivo válido para autorizar la entrada.");
  }
  return {
    motivo,
    usuarioId:req.usuarioCaja._id,
    fecha:new Date()
  };
}