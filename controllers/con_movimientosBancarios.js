import mongoose from "mongoose";
import CuentaBancaria,{SEDES_BANCARIAS,toleranciaCuenta,toleranciaValida,TOLERANCIA_MAXIMA_BS} from "../models/CuentaBancaria.js";
import MovimientoBancario from "../models/MovimientoBancario.js";
import ConciliacionBancaria,{filtroMovimientosConciliacion,idsMovimientosConciliacion} from "../models/ConciliacionBancaria.js";
import {fallo,diaComercial,comprobarAcceso} from "../utils/controlCaja.js";
import {confirmarTransaccion,traducirErrorTransaccion} from "../utils/transaccionCaja.js";
import {inicializarCuentasBancarias} from "../utils/configuracionCuentasBancarias.js";

// =========================================================
// VALIDACIONES Y CONTROL DE ACCESO
// =========================================================
const CAMPOS_CUENTA="codigo nombre banco moneda sedeTitular sedesOperacion metodos activa toleranciaConciliacionUnidades";
const texto=(v,max,nombre,obligatorio=false)=>{
  if(v==null)v="";
  if(typeof v!=="string"||v.trim().length>max||obligatorio&&!v.trim()){
    throw fallo(400,"Revise "+nombre+".");
  }
  return v.trim();
};
const idValido=(v,nombre)=>{
  if(typeof v!=="string"||!/^[a-fA-F0-9]{24}$/.test(v)){
    throw fallo(400,nombre+" inválido.");
  }
  return v.toLowerCase();
};
const fechaBanco=v=>{
  if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(v)){
    throw fallo(400,"Indique una fecha bancaria válida.");
  }
  return new Date(diaComercial(v)+"T00:00:00.000Z");
};
const opcion=(v,lista,nombre,defecto)=>{
  const dato=v??defecto;
  if(!lista.includes(dato))throw fallo(400,nombre+" inválido.");
  return dato;
};
export function exigirAdministradorBancario(req){
  if(!req.usuarioCaja)throw fallo(401,"Debe iniciar sesión.");
  if(req.usuarioCaja.rol!=="ADMINISTRADOR"){
    throw fallo(403,"Solo la administradora puede modificar la conciliación bancaria.");
  }
}
function sedesPermitidas(req){
  if(!req.usuarioCaja)throw fallo(401,"Debe iniciar sesión.");
  return SEDES_BANCARIAS.filter(s=>s==="MONASTERIO"?
    req.usuarioCaja.accesoMonasterio===true:req.usuarioCaja.accesoTiendita!==false);
}
export function comprobarCuentaBancaria(req,cuenta){
  if(!cuenta)throw fallo(404,"Cuenta bancaria no encontrada.");
  if(!cuenta.sedesOperacion?.length)throw fallo(409,"Cuenta sin sedes configuradas.");
  // EL ESTADO BANCARIO COMPLETO NO SE PUEDE DIVIDIR POR SEDE
  for(const s of cuenta.sedesOperacion)comprobarAcceso(req,s);
  return cuenta;
}
export async function obtenerCuentaBancaria(req,cuentaId,session=null){
  sedesPermitidas(req);
  const cuenta=await CuentaBancaria.findById(idValido(cuentaId,"Cuenta"))
    .session(session);
  return comprobarCuentaBancaria(req,cuenta);
}
function responderError(res,error){
  const e=traducirErrorTransaccion(error);
  if(e.name==="ValidationError")return res.status(400).json({ok:false,mensaje:"Revise los datos del movimiento bancario."});
  if(e.name==="VersionError")return res.status(409).json({ok:false,mensaje:"El movimiento cambió. Actualice la consulta."});
  if(!e.estado)console.error("Error en control bancario:",e);
  return res.status(e.estado||500).json({ok:false,
    mensaje:e.estado?e.message:"No se pudo completar la operación bancaria."});
}

// IMPORTE EXACTO: SIN SEPARADORES DE MILES
export function convertirImporteBancario(valor,moneda){
  const dec=moneda==="USDT"?8:2;
  if(typeof valor!=="string"&&typeof valor!=="number")throw fallo(400,"Importe inválido.");
  const s=String(valor).trim().replace(",",".");
  if(!/^\d+(?:\.\d+)?$/.test(s)||s.length>40)throw fallo(400,"Importe inválido.");
  const [entera,fraccion=""]=s.split(".");
  if(fraccion.length>dec)throw fallo(400,"El importe admite hasta "+dec+" decimales.");
  const u=Number(BigInt(entera+fraccion.padEnd(dec,"0")));
  if(!Number.isSafeInteger(u)||u<=0)throw fallo(400,"Indique un importe positivo y válido.");
  return u;
}

// =========================================================
// TRANSACCIONES E ÍNDICES
// =========================================================
let indices;
export function garantizarIndicesBancarios(){
  if(!indices)indices=Promise.all([
    MovimientoBancario.createIndexes(),ConciliacionBancaria.createIndexes()
  ]).catch(error=>{indices=null;throw error;});
  return indices;
}
export async function transaccionBancaria(operar){
  await garantizarIndicesBancarios();
  const session=await mongoose.startSession();
  try{
    session.startTransaction({readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
    const resultado=await operar(session);
    await confirmarTransaccion(session);
    return resultado;
  }catch(error){
    if(session.inTransaction())await session.abortTransaction().catch(()=>{});
    throw error;
  }finally{
    await session.endSession();
  }
}
// SERIALIZAR ALTAS DE LA MISMA CUENTA PARA COMPROBAR DUPLICADOS
async function bloquearCuenta(cuenta,session){
  const r=await CuentaBancaria.collection.updateOne(
    {_id:cuenta._id},
    {$inc:{__v:1}},
    {session}
  );
  if(r.matchedCount!==1)throw fallo(409,"La cuenta bancaria cambió.");
}

// =========================================================
// INICIALIZAR Y CONSULTAR CUENTAS
// =========================================================
export async function inicializarCuentas(req,res){
  try{
    exigirAdministradorBancario(req);
    const datos=await inicializarCuentasBancarias(req);
    return res.json({ok:true,...datos});
  }catch(error){return responderError(res,error);}
}
export async function listarCuentasBancarias(req,res){
  try{
    const permitidas=sedesPermitidas(req);
    const sede=opcion(req.query.sede,[...SEDES_BANCARIAS,"TODAS"],"Sede","TODAS");
    if(sede!=="TODAS")comprobarAcceso(req,sede);
    const cuentas=await CuentaBancaria.find({
      sedesOperacion:{$in:sede==="TODAS"?permitidas:[sede]}
    }).select(CAMPOS_CUENTA).sort({moneda:1,nombre:1}).lean();
    return res.json({ok:true,
      cuentas:cuentas.map(c=>({...c,toleranciaConciliacionUnidades:toleranciaCuenta(c),
        accesoEstadoBancario:c.sedesOperacion.length>0&&c.sedesOperacion.every(s=>permitidas.includes(s))
      })),
      puedeConciliar:req.usuarioCaja.rol==="ADMINISTRADOR"
    });
  }catch(error){return responderError(res,error);}
}

// =========================================================
// CONSULTAR Y CONFIGURAR TOLERANCIA POR CUENTA (ADMINISTRADORA)
// =========================================================
export async function consultarToleranciaBancaria(req,res){
  try{
    exigirAdministradorBancario(req);
    const cuenta=await obtenerCuentaBancaria(req,req.params.id);
    const tolerancia=toleranciaCuenta(cuenta);
    if(tolerancia===null)throw fallo(409,"Revise la configuración de tolerancia de la cuenta.");
    return res.json({ok:true,toleranciaUnidades:tolerancia,maximoUnidades:cuenta.moneda==="BS"?TOLERANCIA_MAXIMA_BS:0});
  }catch(error){return responderError(res,error);}
}
export async function guardarToleranciaBancaria(req,res){
  try{
    exigirAdministradorBancario(req);
    const cuenta=await obtenerCuentaBancaria(req,req.params.id);
    if(cuenta.moneda!=="BS"||!cuenta.activa)throw fallo(400,"Solo configure la tolerancia de cuentas activas en bolívares.");
    const antes=toleranciaCuenta(cuenta),{toleranciaUnidades:n,toleranciaAnteriorUnidades:esperada}=req.body||{};
    if(!toleranciaValida(n))throw fallo(400,"Indique una tolerancia entre 0,00 y 100,00 Bs.");
    if(antes===null||esperada!==antes)throw fallo(409,"La tolerancia cambió. Consulte el valor vigente antes de guardar.");
    if(n!==antes){
      const ahora=new Date();
      const r=await CuentaBancaria.collection.updateOne({_id:cuenta._id,__v:cuenta.__v},{$set:{
        toleranciaConciliacionUnidades:n,toleranciaAnteriorUnidades:antes,fechaCambioTolerancia:ahora,
        cambioToleranciaPor:req.usuarioCaja._id,modificadoPor:req.usuarioCaja._id,updatedAt:ahora
      },$inc:{__v:1}});
      if(r.matchedCount!==1)throw fallo(409,"La cuenta cambió. Consulte nuevamente la tolerancia.");
    }
    return res.json({ok:true,toleranciaUnidades:n,maximoUnidades:TOLERANCIA_MAXIMA_BS,mensaje:"Tolerancia guardada correctamente."});
  }catch(error){return responderError(res,error);}
}

// =========================================================
// LISTAR MOVIMIENTOS REALES DE UNA CUENTA
// =========================================================
export async function listarMovimientosBancarios(req,res){
  try{
    await obtenerCuentaBancaria(req,req.query.cuentaId);
    const desde=fechaBanco(req.query.desde),hasta=fechaBanco(req.query.hasta);
    const fin=new Date(hasta.getTime()+86400000);
    if(desde>hasta||fin-desde>93*86400000)throw fallo(400,"Seleccione un período válido de hasta 93 días.");
    const estado=opcion(req.query.estado,["TODOS","ACTIVO","ANULADO"],"Estado","ACTIVO");
    const tipo=opcion(req.query.tipo,["TODOS","INGRESO","EGRESO"],"Tipo","TODOS");
    const situacion=opcion(req.query.situacion,["TODOS","PENDIENTE","CONCILIADO","CLASIFICADO","ANULADO","NO_APLICA"],"Situación","TODOS");
    const buscar=texto(req.query.buscar,150,"la búsqueda").toUpperCase();
    const filtro={cuentaId:req.query.cuentaId,fecha:{$gte:desde,$lt:fin}};
    if(estado!=="TODOS")filtro.estado=estado;
    if(tipo!=="TODOS")filtro.tipo=tipo;
    const movimientos=await MovimientoBancario.find(filtro)
      .sort({fecha:1,_id:1}).limit(10001).lean();
    if(movimientos.length>10000)throw fallo(400,"Hay demasiados movimientos. Reduzca el período.");
    const conc=new Map();
    for(let i=0;i<movimientos.length;i+=500){
      const ids=movimientos.slice(i,i+500).map(m=>m._id);
      const lista=await ConciliacionBancaria.find({
        ...filtroMovimientosConciliacion(ids),estado:"VIGENTE"
      }).select("movimientoId movimientosBanco tipo clasificacion sedeClasificacion").lean();
      for(const c of lista){
        for(const id of idsMovimientosConciliacion(c))conc.set(String(id),c);
      }
    }
    const filas=movimientos.map(m=>{
      const c=conc.get(String(m._id));
      const estadoConciliacion=m.estado==="ANULADO"?"ANULADO":
        c?(c.tipo==="PAGOS"?"CONCILIADO":"CLASIFICADO"):m.tipo==="EGRESO"?"NO_APLICA":"PENDIENTE";
      return {...m,estadoConciliacion,tipoConciliacion:c?.tipo||null,
        clasificacion:c?.clasificacion||"",sedeClasificacion:c?.sedeClasificacion||"",
        conciliacionId:c?String(c._id):null};
    }).filter(m=>(situacion==="TODOS"||m.estadoConciliacion===situacion)&&
      (!buscar||[m.referencia,m.lote,m.descripcion].some(t=>String(t??"").toUpperCase().includes(buscar))));
    const resumen={ingresosUnidades:0,egresosUnidades:0,pendientesUnidades:0,conciliadosUnidades:0,
      clasificadosIngresosUnidades:0,clasificadosEgresosUnidades:0};
    for(const m of filas){
      if(m.estado!=="ACTIVO")continue;
      if(m.tipo==="INGRESO")resumen.ingresosUnidades+=m.montoUnidades;
      else resumen.egresosUnidades+=m.montoUnidades;
      if(m.estadoConciliacion==="PENDIENTE")resumen.pendientesUnidades+=m.montoUnidades;
      if(m.estadoConciliacion==="CONCILIADO")resumen.conciliadosUnidades+=m.montoUnidades;
      if(m.estadoConciliacion==="CLASIFICADO"){
        const campo=m.tipo==="INGRESO"?"clasificadosIngresosUnidades":"clasificadosEgresosUnidades";
        resumen[campo]+=m.montoUnidades;
      }
    }
    if(Object.values(resumen).some(n=>!Number.isSafeInteger(n))){
      throw fallo(400,"Reduzca el período para calcular los totales.");
    }
    return res.json({ok:true,movimientos:filas,resumen,total:filas.length,
      puedeConciliar:req.usuarioCaja.rol==="ADMINISTRADOR"});
  }catch(error){return responderError(res,error);}
}

// =========================================================
// REGISTRAR MOVIMIENTO MANUAL
// =========================================================
export async function registrarMovimientoBancario(req,res){
  try{
    exigirAdministradorBancario(req);
    const b=req.body||{};
    const cuentaId=idValido(b.cuentaId,"Cuenta");
    // LA PANTALLA DEBE CONSERVAR ESTE ID SI REINTENTA EL MISMO ENVÍO
    const solicitud=texto(b.idSolicitud,36,"el identificador de solicitud",true).toLowerCase();
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(solicitud)){
      throw fallo(400,"Identificador de solicitud inválido.");
    }
    const datos=await transaccionBancaria(async session=>{
      const cuenta=await obtenerCuentaBancaria(req,cuentaId,session);
      if(!cuenta.activa)throw fallo(409,"La cuenta está inactiva.");
      const fecha=fechaBanco(b.fecha);
      const tipo=opcion(b.tipo,["INGRESO","EGRESO"],"Tipo","INGRESO");
      const metodo=opcion(b.metodo,["",...cuenta.metodos],"Método","");
      const montoUnidades=convertirImporteBancario(b.monto,cuenta.moneda);
      const referencia=texto(b.referencia,150,"la referencia");
      const lote=texto(b.lote,80,"el lote");
      const descripcion=texto(b.descripcion,500,"la descripción");
      const claveOrigen="MANUAL:"+solicitud;
      await bloquearCuenta(cuenta,session);
      const anterior=await MovimientoBancario.findOne({cuentaId,claveOrigen}).session(session);
      if(anterior){
        const coincide=anterior.estado==="ACTIVO"&&anterior.fecha.getTime()===fecha.getTime()&&
          anterior.tipo===tipo&&anterior.metodo===metodo&&anterior.montoUnidades===montoUnidades&&
          anterior.referencia===referencia&&anterior.lote===lote&&anterior.descripcion===descripcion;
        if(!coincide)throw fallo(409,"La solicitud ya fue utilizada. Consulte los movimientos.");
        return {movimiento:anterior,existente:true};
      }
      // NO REPETIR MOVIMIENTOS CON IGUAL IDENTIFICACIÓN BANCARIA
      if(referencia||lote){
        const duplicado=await MovimientoBancario.exists({
          cuentaId,fecha,tipo,montoUnidades,referencia,lote,estado:"ACTIVO"
        }).session(session);
        if(duplicado)throw fallo(409,"Ya existe un movimiento activo con estos datos bancarios.");
      }
      const movimiento=new MovimientoBancario({
        cuentaId,moneda:cuenta.moneda,fecha,tipo,metodo,montoUnidades,
        referencia,lote,descripcion,claveOrigen,origen:"MANUAL",
        registradoPor:req.usuarioCaja._id
      });
      await movimiento.save({session});
      return {movimiento,existente:false};
    });
    return res.status(datos.existente?200:201).json({ok:true,...datos});
  }catch(error){return responderError(res,error);}
}

// =========================================================
// ANULAR MOVIMIENTO SIN ELIMINAR SU HISTORIAL
// =========================================================
export async function anularMovimientoBancario(req,res){
  try{
    exigirAdministradorBancario(req);
    const id=idValido(req.params.id,"Movimiento");
    const motivo=texto(req.body?.motivo,1000,"el motivo de anulación",true);
    const version=req.body?.version;
    if(!Number.isSafeInteger(version)||version<0)throw fallo(400,"Actualice el movimiento.");
    const movimiento=await transaccionBancaria(async session=>{
      const m=await MovimientoBancario.findById(id).session(session);
      if(!m)throw fallo(404,"Movimiento no encontrado.");
      await obtenerCuentaBancaria(req,String(m.cuentaId),session);
      if(m.estado!=="ACTIVO"||m.__v!==version)throw fallo(409,"El movimiento cambió. Actualice la consulta.");
      const conciliado=await ConciliacionBancaria.exists({
        ...filtroMovimientosConciliacion([m._id]),estado:"VIGENTE"
      }).session(session);
      if(conciliado)throw fallo(409,"Primero debe revertir la conciliación vigente.");
      m.estado="ANULADO";
      m.anuladoPor=req.usuarioCaja._id;
      m.fechaAnulacion=new Date();
      m.motivoAnulacion=motivo;
      await m.save({session});
      return m;
    });
    return res.json({ok:true,movimiento,mensaje:"Movimiento bancario anulado."});
  }catch(error){return responderError(res,error);}
}
