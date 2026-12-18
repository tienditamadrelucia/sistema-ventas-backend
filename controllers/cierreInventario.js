
import mongoose from "mongoose";
import Producto from "../models/Producto.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import Ventas from "../models/dbVentas.js";
import {movimientosVentaInventario} from "../utils/saldoInventario.js";
import {incidenciasEntregasCierre} from "../utils/facturacionPedidos.js";
import Gastos from "../models/dbGastos.js";
import Caja from "../models/dbCaja.js";
import Inventario from "../models/dbInventario.js";
import Ingresos from "../models/dbIngresos.js";
import CierreInventario from "../models/CierreInventario.js";
import {createHash} from "node:crypto";
import {tocarDias} from "../utils/transaccionCaja.js";
import {aperturaDesdeInventario} from "../utils/aperturaDesdeInventario.js";
import {fallo,comprobarAcceso} from "../utils/controlCaja.js";

const filtroSedeCierre=sede=>sede==="MONASTERIO"?{sede}:{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
const modelos=[Entrada,Salida,Ventas,Gastos,Caja,Inventario,Ingresos];
const tolerancia=0.000001;
const excepciones=new Set([750,353,505,46,405,637,919]);
const cantidadValida=v=>typeof v==="number"&&Number.isFinite(v)&&v>=0;
const firmaVista=datos=>createHash("sha256").update(JSON.stringify([datos.sede,datos.anio,datos.mes,datos.tipoCierre,datos.detalles])).digest("hex");
function periodoCierre(anio,mes){
  const a=Number(anio),m=Number(mes);
  if(!Number.isSafeInteger(a)||a<2000||a>9999||!Number.isSafeInteger(m)||m<1||m>12)throw fallo(400,"Seleccione un mes y un año válidos.");
  return {anio:a,mes:m,inicio:new Date(Date.UTC(a,m-1,1)),fin:new Date(Date.UTC(a,m,1))};
}
// =========================================================
// RESUMEN DEL INVENTARIO EN EL PERÍODO
// =========================================================
// =========================================================
// RESUMEN DEL INVENTARIO EN EL PERÍODO
// =========================================================
function resumenCierre(productos,entradas,salidas,ventasInventario,creditos,anterior){
  const incidencias=[];
  const bases=new Map((anterior?.detalles||[]).map(f=>[String(f.productoId),f.stockFinal]));
  const mapa=new Map(productos.map(p=>{
    const id=String(p._id);
    const base=bases.has(id)?bases.get(id):null;
    return [id,{
      productoId:id,
      codigo:p.codigo,
      descripcion:p.descripcion||"SIN DESCRIPCIÓN",
      unidad:p.medida||"",
      stockInicial:base,
      stockInicialReferencia:p.stock??null,
      versionProductoAntes:p.__v??0,
      baseConfirmada:cantidadValida(base),
      entradas:0,
      salidas:0,
      ventasContado:0,
      ventasCredito:0,
      stockFinal:null,
      stockFinalSimulado:null
    }];
  }));

  // =========================================================
  // ACUMULAR MOVIMIENTOS
  // =========================================================
  function sumar(fila,campo){
    const producto=mapa.get(String(fila.productoId));
    if(!producto){
      incidencias.push({
        motivo:"Movimiento de un producto que ya no existe en esta sede.",
        id:String(fila._id),
        productoId:String(fila.productoId)
      });
      return;
    }
    if(!cantidadValida(fila.cantidad)){
      incidencias.push({
        motivo:"Cantidad inválida en un movimiento.",
        id:String(fila._id),
        codigo:producto.codigo
      });
      return;
    }
    producto[campo]+=fila.cantidad;
    if(!Number.isFinite(producto[campo])){
      incidencias.push({
        motivo:"La suma de cantidades supera el rango permitido.",
        codigo:producto.codigo
      });
    }
  }

  entradas.forEach(f=>sumar(f,"entradas"));
  salidas.forEach(f=>sumar(f,"salidas"));

  // VENTAS QUE AFECTAN REALMENTE AL INVENTARIO
  ventasInventario.forEach(f=>sumar(f,"ventasContado"));

  // CRÉDITOS REGISTRADOS: CONTROL INFORMATIVO
  creditos.forEach(f=>sumar(f,"ventasCredito"));

  // =========================================================
  // CALCULAR EXISTENCIAS FINALES
  // =========================================================
  const detalles=[...mapa.values()].map(f=>{
    const variacion=f.entradas-f.salidas-f.ventasContado;
    if(f.baseConfirmada){
      f.stockFinal=f.stockInicial+variacion;
      if(f.stockFinal<0&&f.stockFinal>=-tolerancia){
        f.stockFinal=0;
      }
    }else if(typeof f.stockInicialReferencia==="number"&&Number.isFinite(f.stockInicialReferencia)){
      f.stockFinalSimulado=f.stockInicialReferencia+variacion;
    }
    return f;
  }).sort((a,b)=>
    String(a.descripcion).localeCompare(String(b.descripcion),"es",{
      numeric:true,
      sensitivity:"base"
    })||String(a.productoId).localeCompare(String(b.productoId))
  );

  return {detalles,incidencias};
}

function conciliarFisico(detalles,registros,productos,anterior,incidencias){
  const mapaProductos=new Map(productos.map(p=>[String(p._id),p]));
  const mapa=new Map();
  const duplicados=new Set();
  for(const r of registros){
    const id=String(r.productoId);
    const producto=mapaProductos.get(id);
    if(!producto){
      incidencias.push({motivo:"Inventario físico de un producto que no pertenece al catálogo de la sede.",productoId:id});
      continue;
    }
    if(mapa.has(id)){
      duplicados.add(id);
      incidencias.push({codigo:producto.codigo,motivo:"Existen registros físicos duplicados."});
      continue;
    }
    mapa.set(id,r);
  }
  for(const fila of detalles){
    const registro=mapa.get(fila.productoId);
    const producto=mapaProductos.get(fila.productoId);
    fila.stockTeorico=fila.baseConfirmada?fila.stockInicial+fila.entradas-fila.salidas-fila.ventasContado:null;
    fila.stockFisico=null;
    fila.diferenciaInventario=null;
    fila.inventarioIds=[];
    fila.origenStockInicial=fila.baseConfirmada?(anterior?"CIERRE_ANTERIOR":"APERTURA_CONFIRMADA"):null;
    fila.conciliado=false;
    fila.observacionConciliacion="";
    if(!registro||duplicados.has(fila.productoId)){
      incidencias.push({codigo:fila.codigo,motivo:"No existe un conteo físico único para este producto."});
      continue;
    }
    if(registro.estado!=="FINALIZADO"||!registro.finalizadoPor||!registro.fechaFinalizacion){
      incidencias.push({codigo:fila.codigo,motivo:"El inventario físico no está finalizado correctamente."});
      continue;
    }
    if(registro.cierre==="S"){
      incidencias.push({codigo:fila.codigo,motivo:"El inventario físico ya está marcado como cerrado."});
      continue;
    }
    if(registro.categoria!==producto.categoria){
      incidencias.push({codigo:fila.codigo,motivo:"La categoría del inventario físico no coincide con el producto."});
      continue;
    }
    const valor=registro.stockFisico;
    const valido=typeof valor==="number"||(typeof valor==="string"&&/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(valor.trim()));
    const fisico=valido?Number(String(valor).replace(",",".")):NaN;
    if(!cantidadValida(fisico)){
      incidencias.push({codigo:fila.codigo,motivo:"La cantidad física no es válida o está pendiente."});
      continue;
    }
    fila.stockFisico=fisico;
    fila.inventarioIds=[String(registro._id)];
    if(!fila.baseConfirmada){
      const reconstruido=fisico-fila.entradas+fila.salidas+fila.ventasContado;
      if(Number.isFinite(reconstruido)&&reconstruido<-tolerancia&&excepciones.has(fila.codigo)){
        fila.stockInicial=null;
        fila.stockTeorico=null;
        fila.diferenciaInventario=null;
        fila.stockFinal=fisico;
        fila.origenStockInicial="APERTURA_DESCONOCIDA";
        fila.observacionConciliacion="No existe apertura respaldada y los movimientos no permiten reconstruir una apertura no negativa. Se conserva el conteo físico finalizado; la diferencia histórica no es determinable.";
        fila.conciliado=true;
        continue;
      }
      if(!Number.isFinite(reconstruido)||reconstruido<-tolerancia){
        incidencias.push({codigo:fila.codigo,motivo:"No se puede reconstruir una apertura inicial no negativa con los movimientos registrados."});
        continue;
      }
      fila.stockInicial=Math.max(0,reconstruido);
      fila.origenStockInicial="RECONSTRUIDO_DESDE_FISICO";
    }
    fila.stockTeorico=fila.stockInicial+fila.entradas-fila.salidas-fila.ventasContado;
    fila.diferenciaInventario=fisico-fila.stockTeorico;
    fila.stockFinal=fisico;
    fila.conciliado=true;
  }
}
export async function leerVistaPreviaCierreInventario(req,session){
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR")throw fallo(403,"Esta consulta corresponde al administrador.");
  const sede=req.query.sede;
  comprobarAcceso(req,sede);
  const {anio,mes,inicio,fin}=periodoCierre(req.query.anio,req.query.mes);
  const especial=sede==="TIENDITA"&&anio===2026&&mes===11;
  const filtroSede=filtroSedeCierre(sede);
  const filtroPeriodo={...filtroSede,fecha:{$gte:inicio,$lt:fin}};
  const cerrado=await CierreInventario.findOne({sede,anio,mes}).select("-claveOperacion -firmaOperacion").session(session).lean();
  if(cerrado)return {ok:true,estado:"CERRADO",puedeCerrar:false,sede,anio,mes,cierre:cerrado,mensaje:"Este cierre ya fue aplicado. Se muestra el respaldo guardado."};
  const anterior=await CierreInventario.findOne({sede,fechaFin:inicio}).session(session).lean();
  const productos=await Producto.find(filtroSede).select("codigo descripcion medida stock fechaIngreso categoria createdAt __v").session(session).lean();
  const inventariosApertura=anterior?[]:await Inventario.find({...filtroSede,fecha:{$gte:inicio,$lt:new Date(inicio.getTime()+86400000)}}).select("productoId stockFisico stockReal fecha").session(session).lean();
  const apertura=anterior?null:aperturaDesdeInventario(productos,inventariosApertura);
  const aperturasGuardadas=await mongoose.connection.db.collection("aperturasStockInventario").find({sede,fechaBase:inicio},{session}).toArray();
  const basesConfirmadas=new Map((apertura?.bases||[]).map(b=>[String(b.productoId),b.stockInicial]));
  for(const b of aperturasGuardadas)basesConfirmadas.set(String(b.productoId),b.stockInicial);
  const baseParaCalculo=anterior||{detalles:[...basesConfirmadas].map(([productoId,stockFinal])=>({productoId,stockFinal}))};
  const entradas=await Entrada.find(filtroPeriodo).select("productoId cantidad cierre").session(session).lean();
  const salidas=await Salida.find(filtroPeriodo).select("productoId cantidad cierre").session(session).lean();

// =========================================================
// CONSULTAR VENTAS Y ENTREGAS DE PEDIDOS
// =========================================================
const {movimientos,creditos,incidencias:incidenciasVentas}=await movimientosVentaInventario(null,sede,session,{
  todosProductos:true,
  incluirCreditos:true,
  desde:inicio,
  hasta:fin
});
const incidenciasPedidos=await incidenciasEntregasCierre(sede,inicio,fin,session);

  let documentosCerradosAnteriores=false;
  const idsFisicosAnteriores=(anterior?.detalles||[]).flatMap(f=>f.inventarioIds||[]);
  for(const Modelo of modelos){
    const filtro={...filtroPeriodo,cierre:"S"};
    if(Modelo===Inventario&&idsFisicosAnteriores.length)filtro._id={$nin:idsFisicosAnteriores};
    if(await Modelo.exists(filtro).session(session)){
      documentosCerradosAnteriores=true;
      break;
    }
  }
  // =========================================================
// CALCULAR RESUMEN Y CONSOLIDAR INCIDENCIAS
// =========================================================
  const {detalles,incidencias}=resumenCierre(productos,entradas,salidas,movimientos,creditos,baseParaCalculo);
    incidencias.push(
    ...incidenciasVentas.map(motivo=>({motivo})),
    ...incidenciasPedidos
  );
  if(apertura)incidencias.push(...apertura.incidencias);
  if(especial){
    const fisicos=await Inventario.find({...filtroSede,fecha:{$gte:fin,$lt:new Date(fin.getTime()+86400000)}}).session(session).lean();
    conciliarFisico(detalles,fisicos,productos,anterior,incidencias);
  }else{
    for(const fila of detalles){
      if(fila.stockFinal!==null&&fila.stockFinal<0)incidencias.push({codigo:fila.codigo,motivo:"La existencia final sería negativa.",stockFinal:fila.stockFinal});
    }
  }
  const observaciones=[];
  const reconstruidos=detalles.filter(f=>f.origenStockInicial==="RECONSTRUIDO_DESDE_FISICO").length;
  const desconocidos=detalles.filter(f=>f.origenStockInicial==="APERTURA_DESCONOCIDA").length;
  const diferencias=detalles.filter(f=>Number.isFinite(f.diferenciaInventario)&&Math.abs(f.diferenciaInventario)>tolerancia).length;
  const baseConfirmada=detalles.length>0&&detalles.every(f=>f.baseConfirmada);
  const conciliacionCompleta=especial&&detalles.length>0&&detalles.every(f=>f.conciliado);
  if(especial){
    if(!conciliacionCompleta)observaciones.push("Faltan productos por conciliar con el inventario físico finalizado del 01/12/2026.");
  }else{
    if(!anterior&&!basesConfirmadas.size)observaciones.push("No se encontró una apertura válida en el inventario físico del primer día del mes.");
    if(!baseConfirmada)observaciones.push("Hay productos sin saldo inicial respaldado para este mes.");
  }
  if(documentosCerradosAnteriores)observaciones.push("Existen documentos marcados como cerrados por el procedimiento anterior. Requieren revisión.");
  if(incidencias.length)observaciones.push("Hay registros inconsistentes que requieren revisión.");
  const hoyTexto=new Intl.DateTimeFormat("sv-SE",{timeZone:"America/Caracas",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  if(fin>new Date(`${hoyTexto}T00:00:00.000Z`))observaciones.push("El período todavía no ha terminado.");
  if(!detalles.length)observaciones.push("La sede no tiene productos para evaluar.");
  const condicionesInventarioCumplidas=observaciones.length===0;
  const puedeCerrar=condicionesInventarioCumplidas&&(especial?conciliacionCompleta:baseConfirmada);
  const datos={
    ok:true,soloLectura:true,estado:"VISTA_PREVIA",sede,anio,mes,fechaInicio:inicio,fechaFin:fin,
    cierreAnteriorId:anterior?._id||null,
    origenBase:anterior?"CIERRE_ANTERIOR":desconocidos?"APERTURA_PARCIAL_DESCONOCIDA":reconstruidos?"APERTURA_RECONSTRUIDA":"APERTURA_CONFIRMADA",
    tipoCierre:especial?"CONCILIADO_FISICO":"ORDINARIO",
    fechaInventarioFisico:especial?fin:null,
    aperturaInventario:apertura,documentosCerradosAnteriores,baseConfirmada,conciliacionCompleta,
    condicionesInventarioCumplidas,puedeCerrar,reconstruidos,desconocidos,diferencias,detalles,incidencias,observaciones,
    mensaje:"Esta consulta no modifica stock ni documentos."
  };
  datos.firmaVistaPrevia=firmaVista(datos);
  return datos;
}
export async function vistaPreviaCierreInventario(req,res){
  let session;
  try{
    session=await mongoose.connection.startSession();
    let respuesta;
    await session.withTransaction(async()=>{
      respuesta=await leerVistaPreviaCierreInventario(req,session);
    },{readConcern:{level:"snapshot"},readPreference:"primary"});
    return res.json(respuesta);
  }catch(error){
    console.error("Error en vista previa de cierre:",error);
    const mensaje=error.estado?error.message:"No se pudo preparar la vista previa del cierre.";
    return res.status(error.estado||500).json({ok:false,error:mensaje,mensaje});
  }finally{
    if(session)try{await session.endSession();}catch{}
  }
}
export async function confirmarCierreInventario(req,res){
  let session;
  try{
    if(req.usuarioCaja?.rol!=="ADMINISTRADOR")throw fallo(403,"Solo el administrador puede cerrar el mes.");
    const {sede,anio,mes,claveOperacion,confirmar,confirmarConciliacion,confirmarAperturasDesconocidas,firmaVistaPrevia}=req.body;
    comprobarAcceso(req,sede);
    if(confirmar!==true)throw fallo(400,"Debe confirmar el cierre.");
    if(typeof claveOperacion!=="string"||!/^[a-zA-Z0-9_-]{16,100}$/.test(claveOperacion))throw fallo(400,"Clave de operación inválida.");
    const periodo=periodoCierre(anio,mes);
    const especial=sede==="TIENDITA"&&periodo.anio===2026&&periodo.mes===11;
    session=await mongoose.connection.startSession();
    let resultado;
    await session.withTransaction(async()=>{
      const dias=[];
      for(let d=new Date(periodo.inicio);d<periodo.fin;d.setUTCDate(d.getUTCDate()+1)){
        dias.push({fecha:d.toISOString().slice(0,10),sede});
      }
      if(especial)dias.push({fecha:periodo.fin.toISOString().slice(0,10),sede});
      await tocarDias(dias,session);
      const datos=await leerVistaPreviaCierreInventario({usuarioCaja:req.usuarioCaja,query:{sede,anio,mes}},session);
      if(datos.estado==="CERRADO"){
        resultado={ok:true,yaCerrado:true,mensaje:"Este mes ya está cerrado."};
        return;
      }
      if(!datos.puedeCerrar)throw fallo(409,"Existen inconsistencias pendientes. Revise la vista previa.");
      if(especial&&confirmarConciliacion!==true)throw fallo(400,"Debe confirmar expresamente la conciliación física y las aperturas reconstruidas o desconocidas.");
      if(typeof firmaVistaPrevia!=="string"||firmaVistaPrevia!==datos.firmaVistaPrevia)throw fallo(409,"La vista previa no coincide con los datos actuales. Consulte nuevamente antes de cerrar.");
      if(datos.desconocidos>0&&confirmarAperturasDesconocidas!==true)throw fallo(400,"Debe autorizar expresamente las aperturas históricas desconocidas.");
      const firmaOperacion=datos.firmaVistaPrevia;
      const [cierre]=await CierreInventario.create([{
        sede,anio:periodo.anio,mes:periodo.mes,
        fechaInicio:periodo.inicio,fechaFin:periodo.fin,fechaBaseStock:periodo.inicio,
        origenBase:datos.origenBase,tipoCierre:datos.tipoCierre,
        fechaInventarioFisico:datos.fechaInventarioFisico,
        cierreAnteriorId:datos.cierreAnteriorId,
        observacionBase:especial?"Conciliación con inventario físico finalizado del 01/12/2026, realizado antes de los movimientos de diciembre. Las aperturas reconstruidas son valores matemáticos inferidos y no conteos históricos comprobados. Las aperturas desconocidas conservan saldo inicial, teórico y diferencia sin determinar.":datos.cierreAnteriorId?"":"Apertura respaldada por inventario.",
        detalles:datos.detalles,cerradoPor:req.usuarioCaja._id,claveOperacion,firmaOperacion
      }],{session});
      const filtro={...filtroSedeCierre(sede),fecha:{$gte:periodo.inicio,$lt:periodo.fin}};
      for(const Modelo of modelos)await Modelo.updateMany(filtro,{$set:{cierre:"S"}},{session});
      if(especial){
        const ids=datos.detalles.flatMap(f=>f.inventarioIds||[]);
        if(ids.length!==datos.detalles.length||new Set(ids).size!==ids.length)throw fallo(409,"El respaldo físico contiene registros faltantes o duplicados.");
        const bloqueo=await Inventario.updateMany({
          ...filtroSedeCierre(sede),
          _id:{$in:ids},
          fecha:{$gte:periodo.fin,$lt:new Date(periodo.fin.getTime()+86400000)},
          estado:"FINALIZADO",cierre:{$ne:"S"}
        },{$set:{cierre:"S"}},{session});
        if(bloqueo.modifiedCount!==ids.length)throw fallo(409,"No se pudieron bloquear todos los registros del inventario físico.");
      }
      resultado={
        ok:true,cierreId:cierre._id,productos:datos.detalles.length,
        reconstruidos:datos.reconstruidos,desconocidos:datos.desconocidos,diferencias:datos.diferencias,
        mensaje:especial?"Noviembre cerrado y existencias físicas trasladadas a diciembre correctamente.":"Mes cerrado correctamente."
      };
    },{readConcern:{level:"snapshot"},writeConcern:{w:"majority"},readPreference:"primary"});
    return res.json(resultado);
  }catch(error){
    console.error("Error cerrando inventario:",error);
    return res.status(error.estado||500).json({ok:false,mensaje:error.estado?error.message:"No se pudo confirmar el cierre."});
  }finally{
    if(session)try{await session.endSession();}catch{}
  }
}
