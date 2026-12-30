import Moneda from "../models/dbMoneda.js";
import Ventas from "../models/dbVentas.js";
import CuentaBancaria,{toleranciaCuenta} from "../models/CuentaBancaria.js";
import MovimientoBancario from "../models/MovimientoBancario.js";
import ConciliacionBancaria,{CLASIFICACIONES_BANCARIAS,filtroMovimientosConciliacion,idsMovimientosConciliacion,diferenciaCompatibleConciliacion} from "../models/ConciliacionBancaria.js";
import {fallo,comprobarAcceso,diaComercial} from "../utils/controlCaja.js";
import {tocarDias,traducirErrorTransaccion} from "../utils/transaccionCaja.js";
import {CAMPOS_PAGO_BANCARIO,extraerPagosBancarios,normalizarBanco,cuentaSugerida,tipoCoincidenciaReferencia} from "./con_consultaBancaria.js";
import {exigirAdministradorBancario,obtenerCuentaBancaria,transaccionBancaria} from "./con_movimientosBancarios.js";

// =========================================================
// VALIDACIONES
// =========================================================
const texto=v=>String(v??"").trim();
const dia=v=>diaComercial(v);
const idValido=v=>{
  if(typeof v!=="string"||!/^[a-fA-F0-9]{24}$/.test(v))throw fallo(400,"Identificador inválido.");
  return v.toLowerCase();
};
const versionValida=v=>{
  if(!Number.isSafeInteger(v)||v<0)throw fallo(400,"Actualice la información antes de continuar.");
  return v;
};
const motivoValido=(v,obligatorio=false)=>{
  if(v==null)v="";
  if(typeof v!=="string"||v.trim().length>1000||obligatorio&&!v.trim()){
    throw fallo(400,"Indique un motivo válido.");
  }
  return v.trim();
};
const porSedes=sedes=>({
  $or:[
    {sede:{$in:sedes}},
    ...(sedes.includes("TIENDITA")?[{sede:{$exists:false}}]:[])
  ]
});
const claveFactura=(s,f)=>s+":"+f;
function responderError(res,error){
  const e=traducirErrorTransaccion(error);
  if(e.name==="ValidationError")return res.status(400).json({ok:false,mensaje:"Revise los datos de conciliación."});
  if(e.name==="VersionError")return res.status(409).json({ok:false,mensaje:"La conciliación cambió. Actualice la consulta."});
  if(!e.estado)console.error("Error de conciliación bancaria:",e);
  return res.status(e.estado||500).json({ok:false,
    mensaje:e.estado?e.message:"No se pudo completar la conciliación bancaria."});
}
async function obtenerMovimiento(req,id,session=null){
  if(!req.usuarioCaja)throw fallo(401,"Debe iniciar sesión.");
  const m=await MovimientoBancario.findById(idValido(id)).session(session);
  if(!m)throw fallo(404,"Movimiento bancario no encontrado.");
  const cuenta=await obtenerCuentaBancaria(req,String(m.cuentaId),session);
  return {m,cuenta};
}
function validarMovimiento(m,cuenta){
  if(m.estado!=="ACTIVO"||!["INGRESO","EGRESO"].includes(m.tipo)||!cuenta.activa||m.moneda!==cuenta.moneda){
    throw fallo(409,"El movimiento no está activo o no corresponde a esta cuenta.");
  }
  if(!Number.isSafeInteger(m.montoUnidades)||m.montoUnidades<=0)throw fallo(409,"Importe bancario inválido.");
}
function validarIngreso(m,cuenta){
  validarMovimiento(m,cuenta);
  if(m.tipo!=="INGRESO")throw fallo(409,"Solo los ingresos pueden vincularse con facturas.");
}
function comprobarSedePago(req,p,cuenta){
  comprobarAcceso(req,p.sede);
  if(!cuenta.sedesOperacion.includes(p.sede))throw fallo(409,"El pago pertenece a otra sede de operación.");
}
function validarPagoCompatible(req,p,m,cuenta){
  comprobarSedePago(req,p,cuenta);
  if(!Number.isSafeInteger(p.montoUnidades)||p.montoUnidades<=0||
    p.moneda!==m.moneda||!cuenta.metodos.includes(p.metodo)||
    (m.metodo&&p.metodo!==m.metodo)){
    throw fallo(409,"El importe, moneda o método del pago no es compatible con la cuenta.");
  }
}
function bancoDistinto(p,cuenta){
  return Boolean(p.banco&&normalizarBanco(p.banco)!==normalizarBanco(cuenta.banco));
}
// EVIDENCIA DEL CONJUNTO: RECONCILIAR TOTALES, NO INVENTAR REPARTOS
function evidenciaVinculacion(pagos,movimientos,cuenta,comision,totalBanco,total,tolerancia){
  const referencias=pagos.filter(p=>p.metodo!=="PUNTO").map(p=>{
    const tipos=movimientos.filter(m=>!m.metodo||p.metodo===m.metodo)
      .map(m=>tipoCoincidenciaReferencia(p.referencia,m.referencia));
    return {p,tipo:tipos.includes("COMPLETA")?"COMPLETA":tipos.includes("ULTIMOS_6")?"ULTIMOS_6":""};
  });
  const metodos=new Set(pagos.map(p=>p.metodo));
  const metodo=metodos.size===1?pagos[0].metodo:"";
  const metodoCompatible=Boolean(metodo&&metodo!=="PUNTO"&&cuenta.metodos.includes(metodo)&&
    movimientos.every(m=>!m.metodo||m.metodo===metodo));
  // NO IMPUTAR UN INGRESO A PAGOS REGISTRADOS DESPUÉS DE ESE INGRESO
  const dias=movimientos.map(m=>dia(m.fecha)).sort();
  const excesoAdmisible=cuenta.moneda==="BS"?Math.max(0,totalBanco-total):0;
  const fechasCompatibles=pagos.length>0&&pagos.every(p=>dia(p.fecha)<=dias[dias.length-1])&&
    movimientos.every(m=>pagos.some(p=>dia(p.fecha)<=dia(m.fecha)))&&
    dias.every(f=>movimientos.filter(m=>dia(m.fecha)<=f).reduce((s,m)=>s+m.montoUnidades,0)
      <=pagos.filter(p=>dia(p.fecha)<=f).reduce((s,p)=>s+p.montoUnidades,0)+excesoAdmisible);
  const suficiente=metodoCompatible&&fechasCompatibles&&comision===0&&
    diferenciaCompatibleConciliacion(cuenta.moneda,totalBanco-total,tolerancia);
  return {suficiente,metodo,metodoCompatible,fechasCompatibles,
    requiereConfirmarMetodo:cuenta.metodos.length>1&&movimientos.some(m=>!m.metodo),
    referenciasSinCoincidir:referencias.filter(r=>!r.tipo).map(r=>r.p),
    ultimosSeis:referencias.filter(r=>r.tipo==="ULTIMOS_6").map(r=>r.p)};
}
function mismoPago(p,s){
  return p.clave===s.clave&&p.sede===s.sede&&p.factura===s.factura&&
    p.operacion===s.operacion&&p.montoUnidades===s.montoUnidades&&
    dia(p.fecha)===dia(s.fecha)&&p.referencia===texto(s.referencia)&&
    p.banco===texto(s.banco)&&p.lote===texto(s.lote);
}

// RECUPERAR LOS PAGOS REALES, NO CONFIAR EN LOS IMPORTES DEL FRONTEND
async function recuperarPagos(seleccion,session=null){
  if(!Array.isArray(seleccion)||!seleccion.length||seleccion.length>500){
    throw fallo(400,"Seleccione entre 1 y 500 pagos.");
  }
  const claves=new Set(),ids=new Set();
  for(const s of seleccion){
    const partes=typeof s?.clave==="string"?s.clave.split(":"):[];
    if(partes.length!==2||!CAMPOS_PAGO_BANCARIO.some(c=>c.campo===partes[1])){
      throw fallo(400,"Pago inválido.");
    }
    const clave=idValido(partes[0])+":"+partes[1];
    if(s.clave!==clave||claves.has(clave))throw fallo(400,"Hay pagos repetidos o inválidos.");
    claves.add(clave);
    ids.add(partes[0]);
  }
  const docs=await Moneda.find({_id:{$in:[...ids]}}).session(session).lean();
  const actuales=new Map(docs.flatMap(extraerPagosBancarios).map(p=>[p.clave,p]));
  return seleccion.map(s=>{
    const p=actuales.get(s.clave);
    if(!p||!mismoPago(p,s))throw fallo(409,"Uno de los pagos cambió o desapareció. Actualice la consulta.");
    return p;
  });
}

// VERIFICAR QUE LAS FACTURAS EXISTAN Y SEAN ÚNICAS POR SEDE
async function verificarFacturas(pagos,session=null){
  const grupos=new Map();
  for(const p of pagos){
    if(!Number.isSafeInteger(p.factura))throw fallo(409,"Factura inválida.");
    if(!grupos.has(p.sede))grupos.set(p.sede,new Set());
    grupos.get(p.sede).add(p.factura);
  }
  const filtros=[...grupos].map(([s,nums])=>({
    $and:[porSedes([s]),{factura:{$in:[...nums]}}]
  }));
  const ventas=await Ventas.find({$or:filtros})
    .select("fecha sede factura").session(session).lean();
  const mapa=new Map();
  for(const v of ventas){
    const k=claveFactura(v.sede??"TIENDITA",v.factura);
    if(!mapa.has(k))mapa.set(k,[]);
    mapa.get(k).push(v);
  }
  for(const p of pagos){
    if(mapa.get(claveFactura(p.sede,p.factura))?.length!==1){
      throw fallo(409,"Factura inexistente o duplicada: "+p.factura+" ("+p.sede+").");
    }
  }
  return ventas.map(v=>({fecha:v.fecha,sede:v.sede??"TIENDITA"}));
}

// PROTEGER CONTRA ANULACIONES Y CONCILIACIONES SIMULTÁNEAS
async function bloquearMovimiento(m,session){
  const r=await MovimientoBancario.collection.updateOne(
    {_id:m._id,__v:m.__v,estado:m.estado},
    {$inc:{__v:1}},
    {session}
  );
  if(r.matchedCount!==1)throw fallo(409,"El movimiento bancario cambió.");
}
async function verificarPendiente(m,session=null){
  const movimientos=Array.isArray(m)?m:[m];
  if(await ConciliacionBancaria.exists({
    ...filtroMovimientosConciliacion(movimientos.map(x=>x._id)),estado:"VIGENTE"
  }).session(session)){
    throw fallo(409,"Uno de los movimientos ya fue conciliado.");
  }
}
// RECUPERAR IMPORTES, CUENTA Y VERSIONES REALES DEL GRUPO
async function obtenerGrupoBanco(principal,cuenta,adicionales,session){
  if(!Array.isArray(adicionales)||adicionales.length>19){
    throw fallo(400,"Seleccione hasta 20 movimientos bancarios.");
  }
  if(!adicionales.length)return [principal];
  const versiones=new Map();
  for(const a of adicionales){
    const id=idValido(a?.id);
    if(id===String(principal._id)||versiones.has(id)){
      throw fallo(400,"Hay movimientos bancarios repetidos.");
    }
    versiones.set(id,versionValida(a.version));
  }
  const otros=await MovimientoBancario.find({_id:{$in:[...versiones.keys()]}}).session(session);
  if(otros.length!==versiones.size)throw fallo(409,"No se encontraron todos los movimientos.");
  for(const m of otros){
    if(String(m.cuentaId)!==String(principal.cuentaId)||
      m.__v!==versiones.get(String(m._id))){
      throw fallo(409,"Un ingreso cambió o pertenece a otra cuenta. Actualice la consulta.");
    }
    validarIngreso(m,cuenta);
  }
  return [principal,...otros];
}

// =========================================================
// COINCIDENCIA AUTOMÁTICA ESTRICTA
// =========================================================
async function coincidenciaUnica(m,cuenta,session=null){
  if(!m.metodo||!m.referencia||m.metodo==="PUNTO"&&!m.lote)return null;
  const campos=CAMPOS_PAGO_BANCARIO.filter(c=>c.moneda===m.moneda&&c.metodo===m.metodo);
  if(!campos.length)return null;
  const fin=new Date(m.fecha.getTime()+86400000);
  const docs=await Moneda.find({$and:[
    porSedes(cuenta.sedesOperacion),
    {fecha:{$gte:m.fecha,$lt:fin},operacion:{$in:["VENTA","ABONO DE CREDITO"]}},
    {$or:campos.map(c=>({[c.campo]:{$gt:0}}))}
  ]}).session(session).limit(10001).lean();
  if(docs.length>10000)throw fallo(400,"Demasiados pagos para buscar una coincidencia automática.");
  const cuentas=await CuentaBancaria.find({activa:true,moneda:m.moneda,
    sedesOperacion:{$in:cuenta.sedesOperacion}}).session(session).lean();
  const candidatos=docs.flatMap(extraerPagosBancarios).filter(p=>
    p.moneda===m.moneda&&p.metodo===m.metodo&&p.referencia===m.referencia&&
    p.montoUnidades===m.montoUnidades&&dia(p.fecha)===dia(m.fecha)&&
    (m.metodo!=="PUNTO"||p.lote===m.lote)&&
    String(cuentaSugerida(p,cuentas)?._id)===String(cuenta._id));
  if(candidatos.length!==1)return null;
  const duplicado=await MovimientoBancario.exists({
    _id:{$ne:m._id},cuentaId:m.cuentaId,estado:"ACTIVO",tipo:"INGRESO",
    fecha:m.fecha,referencia:m.referencia,montoUnidades:m.montoUnidades
  }).session(session);
  if(duplicado)return null;
  const p=candidatos[0];
  if(await ConciliacionBancaria.exists({estado:"VIGENTE","pagos.clave":p.clave}).session(session))return null;
  try{await verificarFacturas([p],session);}
  catch(e){if(e.estado===409)return null;throw e;}
  return p;
}
export async function sugerirConciliacion(req,res){
  try{
    const {m,cuenta}=await obtenerMovimiento(req,req.params.id);
    validarIngreso(m,cuenta);
    await verificarPendiente(m);
    const pago=await coincidenciaUnica(m,cuenta);
    return res.json({ok:true,pago,version:m.__v,
      mensaje:pago?"Coincidencia exacta encontrada.":"No existe una coincidencia inequívoca."});
  }catch(error){return responderError(res,error);}
}

// =========================================================
// GUARDAR CONCILIACIÓN
// =========================================================
export async function conciliarMovimientoBancario(req,res){
  try{
    exigirAdministradorBancario(req);
    const b=req.body||{},version=versionValida(b.version);
    const tipo=b.tipo??"PAGOS",modo=b.modo??"MANUAL";
    if(!["PAGOS","OTRO_INGRESO","SIN_FACTURA"].includes(tipo)||!["MANUAL","AUTOMATICA"].includes(modo)){
      throw fallo(400,"Tipo o modo de conciliación inválido.");
    }
    const motivo=motivoValido(b.motivo);
    const resultado=await transaccionBancaria(async session=>{
      const {m,cuenta}=await obtenerMovimiento(req,req.params.id,session);
      if(tipo==="SIN_FACTURA")validarMovimiento(m,cuenta);
      else validarIngreso(m,cuenta);
      if(m.__v!==version)throw fallo(409,"El movimiento cambió. Actualice la consulta.");
      const movimientos=await obtenerGrupoBanco(m,cuenta,b.movimientosAdicionales??[],session);
      const agrupado=movimientos.length>1;
      if(agrupado&&(tipo!=="PAGOS"||modo!=="MANUAL")){
        throw fallo(400,"La agrupación solo admite conciliación manual de pagos.");
      }
      const totalBanco=movimientos.reduce((s,x)=>s+x.montoUnidades,0);
      if(!Number.isSafeInteger(totalBanco)||totalBanco<=0)throw fallo(400,"Total bancario inválido.");
      await verificarPendiente(movimientos,session);
      // COMPARTIR EL BLOQUEO CON EL REGISTRO DE MOVIMIENTOS
      const bloqueo=await CuentaBancaria.collection.updateOne(
        {_id:cuenta._id},{$inc:{__v:1}},{session}
      );
      if(bloqueo.matchedCount!==1)throw fallo(409,"La cuenta bancaria cambió.");
      for(const x of [...movimientos].sort((a,b)=>String(a._id).localeCompare(String(b._id)))){
        await bloquearMovimiento(x,session);
      }
      const datos={
        cuentaId:cuenta._id,movimientoId:m._id,moneda:m.moneda,
        movimientosBanco:movimientos.map(x=>({
          movimientoId:x._id,fecha:x.fecha,referencia:x.referencia,lote:x.lote,
          metodo:x.metodo,montoUnidades:x.montoUnidades
        })),
        fechaBanco:m.fecha,referenciaBanco:m.referencia,loteBanco:m.lote,
        tipo,modo,tipoMovimientoBanco:m.tipo,montoBancoUnidades:totalBanco,motivo,
        conciliadoPor:req.usuarioCaja._id
      };
      // CLASIFICACIÓN ADMINISTRATIVA SIN EXIGIR UNA FACTURA
      if(tipo!=="PAGOS"){
        if(modo!=="MANUAL"||!CLASIFICACIONES_BANCARIAS.includes(b.clasificacion)){
          throw fallo(400,"Seleccione la clasificación del movimiento.");
        }
        if(b.clasificacion==="OTRO"&&!motivo){
          throw fallo(400,"Indique brevemente de qué se trata el movimiento.");
        }
        const sede=b.sedeClasificacion??"";
        const sedeClasificacion=sede||
          (cuenta.sedesOperacion.length===1?cuenta.sedesOperacion[0]:"");
        if(sedeClasificacion){
          if(!cuenta.sedesOperacion.includes(sedeClasificacion)){
            throw fallo(400,"La sede no corresponde a la cuenta.");
          }
          comprobarAcceso(req,sedeClasificacion);
        }
        if(b.pagos!=null&&(!Array.isArray(b.pagos)||b.pagos.length)||
          b.comisionUnidades!=null&&b.comisionUnidades!==0){
          throw fallo(400,"Un movimiento sin factura no debe incluir pagos ni comisión de una venta.");
        }
        datos.clasificacion=b.clasificacion;
        datos.sedeClasificacion=sedeClasificacion;
      }else{
        const pagos=await recuperarPagos(b.pagos,session);
        for(const p of pagos){
          for(const x of movimientos)validarPagoCompatible(req,p,x,cuenta);
        }
        const ventas=await verificarFacturas(pagos,session);
        // UTILIZAR EL MISMO BLOQUEO DE DÍA QUE LAS OPERACIONES DE VENTA
        const alcances=[...pagos,...ventas];
        if(modo==="AUTOMATICA"){
          alcances.push(...cuenta.sedesOperacion.map(s=>({sede:s,fecha:m.fecha})));
        }
        await tocarDias(alcances,session);
        const existe=await ConciliacionBancaria.exists({
          estado:"VIGENTE","pagos.clave":{$in:pagos.map(p=>p.clave)}
        }).session(session);
        if(existe)throw fallo(409,"Uno de los pagos ya está conciliado.");
        const total=pagos.reduce((s,p)=>s+p.montoUnidades,0);
        const comision=b.comisionUnidades??0;
        if(!Number.isSafeInteger(total)||!Number.isSafeInteger(comision)||comision<0||comision>total){
          throw fallo(400,"Monto de pagos o comisión inválidos.");
        }
        const tolerancia=toleranciaCuenta(cuenta);
        if(tolerancia===null)throw fallo(409,"Revise la tolerancia configurada en la cuenta.");
        if(modo==="MANUAL"&&b.toleranciaEsperadaUnidades!=null&&b.toleranciaEsperadaUnidades!==tolerancia){
          throw fallo(409,"Cambió la tolerancia de esta cuenta. Consulte nuevamente el valor vigente.");
        }
        const diferencia=totalBanco-(total-comision);
        const evidencia=evidenciaVinculacion(pagos,movimientos,cuenta,comision,totalBanco,total,tolerancia);
        const distintos=pagos.filter(p=>bancoDistinto(p,cuenta));
        const referenciasSinCoincidir=evidencia.referenciasSinCoincidir;
        const multipago=pagos.length>1&&!pagos.every(p=>p.metodo==="PUNTO");
        const requiereGrupo=agrupado||multipago;
        const requiereReferencia=referenciasSinCoincidir.length>0;
        const requiereExcepcion=requiereGrupo||distintos.length>0||requiereReferencia;
        const porUltimosSeis=evidencia.ultimosSeis.length>0;
        const ajusteCentimos=modo==="MANUAL"&&evidencia.suficiente&&diferencia!==0;
        // LAS EXCEPCIONES NO SE CONCILIAN AUTOMÁTICAMENTE NI CON COMISIONES
        if(distintos.length&&(modo!=="MANUAL"||b.confirmarBancoReceptor!==true)){
          throw fallo(409,"Banco registrado: "+distintos[0].banco+
            ". Cuenta receptora: "+cuenta.nombre+". Confirme el banco receptor real.");
        }
        if(requiereExcepcion){
          if(modo!=="MANUAL"||!evidencia.suficiente){
            throw fallo(400,"Revise el conjunto: un mismo método distinto de punto, fechas compatibles, sin comisión y total exacto o diferencia dentro de la tolerancia configurada"+(cuenta.moneda==="BS"?" ("+(tolerancia/100).toFixed(2).replace(".",",")+" Bs.).":". En otras monedas se requiere importe exacto."));
          }
          if(requiereGrupo&&b.confirmarGrupo!==true){
            throw fallo(400,"Confirme que todos los ingresos y pagos seleccionados corresponden entre sí.");
          }
          if(requiereReferencia&&b.confirmarReferencias!==true){
            throw fallo(400,"Verifique los comprobantes y confirme las referencias distintas o ausentes.");
          }
          if(!motivo)throw fallo(400,"Indique cómo verificó los ingresos y pagos seleccionados.");
        }
        const confirmarMetodo=modo==="MANUAL"&&evidencia.suficiente&&evidencia.requiereConfirmarMetodo&&
          (requiereExcepcion||porUltimosSeis||ajusteCentimos);
        if(confirmarMetodo&&b.confirmarMetodo!==true){
          throw fallo(400,"Confirme el método de los ingresos bancarios que no lo especifican.");
        }
        if(ajusteCentimos&&(b.confirmarCentimos!==true||!motivo)){
          throw fallo(400,"Confirme la diferencia de importe e indique el motivo.");
        }
        // CONSERVAR EL FLUJO DE LIQUIDACIONES DE PUNTO Y OTRAS DIFERENCIAS JUSTIFICADAS
        const revisar=pagos.some(p=>!cuentaSugerida(p,[cuenta])||
          (p.metodo==="PUNTO"&&(!p.lote||m.lote&&p.lote!==m.lote||
            !(p.referencia&&p.referencia===m.referencia)&&!(p.lote&&p.lote===m.lote)))||
          (p.metodo!=="PUNTO"&&!evidencia.fechasCompatibles));
        if((diferencia!==0||comision>0||revisar)&&!motivo){
          throw fallo(400,"Justifique la diferencia, comisión o falta de coincidencia bancaria.");
        }
        if(modo==="AUTOMATICA"){
          const p=await coincidenciaUnica(m,cuenta,session);
          if(!p||pagos.length!==1||p.clave!==pagos[0].clave||comision||diferencia){
            throw fallo(409,"No existe una coincidencia automática única y exacta.");
          }
        }
        // TRAZABILIDAD: EL PAGO ORIGINAL NO SE MODIFICA
        const notas=[];
        if(requiereGrupo)notas.push("Agrupación de "+movimientos.length+" ingreso(s) y "+pagos.length+" pago(s) confirmada por la administradora.");
        if(porUltimosSeis)notas.push("Coincidencia por los últimos seis dígitos de la referencia en "+evidencia.ultimosSeis.length+" pago(s).");
        if(requiereReferencia)notas.push("Comprobantes de "+referenciasSinCoincidir.length+" pago(s) con referencia distinta o ausente verificados por la administradora.");
        if(confirmarMetodo)notas.push("Método confirmado por la administradora para ingresos sin método registrado: "+evidencia.metodo+".");
        if(ajusteCentimos)notas.push("Diferencia de importe confirmada: "+(diferencia>0?"+":"")+
          (diferencia/100).toFixed(2).replace(".",",")+" Bs. (banco menos sistema). Tolerancia vigente: "+(tolerancia/100).toFixed(2).replace(".",",")+" Bs.");
        if(distintos.length)notas.push("Banco receptor confirmado por la administradora: "+cuenta.nombre+
          " ("+cuenta.banco+"). Banco original de "+distintos.length+" pago(s) conservado.");
        const motivoAuditado=[...notas,motivo].filter(Boolean).join(" ");
        if(motivoAuditado.length>1000)throw fallo(400,"Reduzca la observación para conservar la auditoría completa.");
        datos.motivo=motivoAuditado;
        Object.assign(datos,{
          pagos:pagos.map(p=>({
            monedaId:p.monedaId,campo:p.campo,clave:p.clave,sede:p.sede,
            fecha:p.fecha,factura:p.factura,operacion:p.operacion,
            referencia:p.referencia,banco:p.banco,lote:p.lote,montoUnidades:p.montoUnidades
          })),
          referenciasVerificadas:referenciasSinCoincidir.map(p=>p.clave),
          montoSistemaUnidades:total,comisionUnidades:comision,diferenciaUnidades:diferencia,toleranciaAplicadaUnidades:tolerancia
        });
      }
      const conciliacion=new ConciliacionBancaria(datos);
      await conciliacion.save({session});
      return conciliacion;
    });
    return res.status(201).json({ok:true,conciliacion:resultado,mensaje:"Conciliación guardada correctamente."});
  }catch(error){return responderError(res,error);}
}

// =========================================================
// HISTORIAL Y REVERSIÓN
// =========================================================
function comprobarAccesoConciliacion(req,c){
  for(const p of c.pagos)comprobarAcceso(req,p.sede);
  if(c.sedeClasificacion)comprobarAcceso(req,c.sedeClasificacion);
}
export async function historialConciliacionBancaria(req,res){
  try{
    const {m}=await obtenerMovimiento(req,req.params.id);
    const historial=await ConciliacionBancaria.find(filtroMovimientosConciliacion([m._id]))
      .sort({fechaConciliacion:-1,_id:-1}).lean();
    for(const c of historial)comprobarAccesoConciliacion(req,c);
    const vigente=historial.find(c=>c.estado==="VIGENTE");
    let alertas=[];
    if(vigente?.pagos.length){
      const docs=await Moneda.find({_id:{$in:vigente.pagos.map(p=>p.monedaId)}}).lean();
      const actuales=new Map(docs.flatMap(extraerPagosBancarios).map(p=>[p.clave,p]));
      alertas=vigente.pagos.filter(p=>!actuales.has(p.clave)||!mismoPago(actuales.get(p.clave),p))
        .map(p=>({clave:p.clave,factura:p.factura,mensaje:"Pago modificado o eliminado después de conciliar."}));
    }
    return res.json({ok:true,historial,alertas,versionMovimiento:m.__v});
  }catch(error){return responderError(res,error);}
}
export async function revertirConciliacionBancaria(req,res){
  try{
    exigirAdministradorBancario(req);
    const id=idValido(req.params.id),version=versionValida(req.body?.version);
    const motivo=motivoValido(req.body?.motivo,true);
    const resultado=await transaccionBancaria(async session=>{
      const c=await ConciliacionBancaria.findById(id).session(session);
      if(!c)throw fallo(404,"Conciliación no encontrada.");
      await obtenerCuentaBancaria(req,String(c.cuentaId),session);
      comprobarAccesoConciliacion(req,c);
      if(c.estado!=="VIGENTE"||c.__v!==version)throw fallo(409,"La conciliación cambió. Actualice la consulta.");
      const ids=idsMovimientosConciliacion(c);
      const movimientos=await MovimientoBancario.find({_id:{$in:ids}}).session(session);
      if(c.movimientosBanco?.length&&movimientos.length!==ids.length){
        throw fallo(409,"Faltan movimientos vinculados. Revise la conciliación antes de revertir.");
      }
      for(const m of movimientos.sort((a,b)=>String(a._id).localeCompare(String(b._id)))){
        if(String(m.cuentaId)!==String(c.cuentaId))throw fallo(409,"El movimiento pertenece a otra cuenta.");
        await bloquearMovimiento(m,session);
      }
      c.estado="REVERTIDA";
      c.revertidoPor=req.usuarioCaja._id;
      c.fechaReversion=new Date();
      c.motivoReversion=motivo;
      await c.save({session});
      return c;
    });
    return res.json({ok:true,conciliacion:resultado,mensaje:"Conciliación revertida correctamente."});
  }catch(error){return responderError(res,error);}
}
