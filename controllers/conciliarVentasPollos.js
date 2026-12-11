import mongoose from "mongoose";
import {createHash} from "node:crypto";
import LoteCrianza from "../models/LoteCrianza.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import Producto from "../models/Producto.js";
import Vendidos from "../models/dbVendidos.js";
import Ventas from "../models/dbVentas.js";
import ConciliacionPollos from "../models/ConciliacionPollos.js";
import {comprobarAcceso,exigirAdministrador,validarSede,diaComercial,fallo} from "../utils/controlCaja.js";
import {saldoInventario,filtroSedeStock} from "../utils/saldoInventario.js";
import {tocarDias} from "../utils/transaccionCaja.js";
import {consultarSaldoLote} from "./consumoLote.js";
const identificador=v=>String(v||"");
const idValido=v=>typeof v==="string"&&/^[a-fA-F0-9]{24}$/.test(v);
const PRESENTACIONES=["PIEZA","PAQUETE_DOS","SOLO_PESO"];
function fechaDia(v){
  if(!v)return "";
  const f=new Date(v);
  return Number.isFinite(f.getTime())?f.toISOString().slice(0,10):"";
}
function hoy(){
  const partes=new Intl.DateTimeFormat("en-US",{
    timeZone:"America/Caracas",year:"numeric",month:"2-digit",day:"2-digit"
  }).formatToParts(new Date());
  const parte=tipo=>partes.find(p=>p.type===tipo).value;
  return `${parte("year")}-${parte("month")}-${parte("day")}`;
}
function gramos(v){
  if(typeof v!=="number"||!Number.isFinite(v))return NaN;
  const g=Math.round(v*1000);
  return Number.isSafeInteger(g)&&Math.abs(v*1000-g)<0.000001?g:NaN;
}
function responderError(res,error){
  console.error("Conciliación de pollos:",error);
  return res.status(error.estado||500).json({
    ok:false,
    mensaje:error.estado?error.message:"No se pudo completar la conciliación de pollos."
  });
}
function estadoVendido(v){
  return {
    loteId:v.loteId||null,
    presentacionProduccion:v.presentacionProduccion||null,
    cantidadPresentaciones:v.cantidadPresentaciones??null,
    cantidad:v.cantidad,
    precio:v.precio,
    dscto:v.dscto,
    total:v.total,
    factura:v.factura,
    descuentaInventario:v.descuentaInventario!==false
  };
}
// CONSULTAR VENTAS PENDIENTES
export async function consultarVentasPollosPendientes(req,res){
  let session;
  try{
    exigirAdministrador(req);
    const sede=validarSede(req.query.sede||"MONASTERIO");
    comprobarAcceso(req,sede);
    session=await mongoose.startSession();
    let resultado;
    await session.withTransaction(async()=>{
      const lotes=await LoteCrianza.find({
        sede:"MONASTERIO",especie:"POLLOS"
      }).select("nombre fechaInicio").session(session).lean();
      const loteIds=lotes.map(l=>l._id);
      const entradas=await Entrada.find({
        ...filtroSedeStock(sede),
        loteId:{$in:loteIds}
      }).session(session).lean();
      const productoIds=[...new Set(entradas.map(e=>identificador(e.productoId)))];
      const productos=await Producto.find({
        ...filtroSedeStock(sede),
        _id:{$in:productoIds}
      }).session(session).lean();
      const productoMap=new Map(productos.map(p=>[identificador(p._id),p]));
      const loteMap=new Map(lotes.map(l=>[identificador(l._id),l]));
      const vendidos=await Vendidos.find({
        ...filtroSedeStock(sede),
        productoId:{$in:productoIds},
        loteId:null,
        descuentaInventario:{$ne:false}
      }).session(session).lean();
      const facturas=[...new Set(vendidos.map(v=>v.factura))];
      const ventas=await Ventas.find({
        ...filtroSedeStock(sede),
        factura:{$in:facturas}
      }).select("factura fecha estado tipoMovimiento sede").session(session).lean();
      const pendientes=[];
      const incidencias=[];
      const saldos=new Map();
      for(const vendido of vendidos){
        const cabeceras=ventas.filter(v=>v.factura===vendido.factura);
        if(cabeceras.length!==1){
          incidencias.push({
            vendidoId:vendido._id,
            factura:vendido.factura,
            mensaje:"La factura no tiene una cabecera única."
          });
          continue;
        }
        const venta=cabeceras[0];
        if(venta.estado==="CREDITO"||venta.tipoMovimiento==="OTRO_INGRESO")continue;
        const fechaVenta=fechaDia(venta.fecha);
        if(!fechaVenta){
          incidencias.push({
            vendidoId:vendido._id,
            factura:vendido.factura,
            mensaje:"La fecha de la venta no es válida."
          });
          continue;
        }
        const productoId=identificador(vendido.productoId);
        const producto=productoMap.get(productoId);
        if(!producto){
          incidencias.push({
            vendidoId:vendido._id,
            factura:vendido.factura,
            mensaje:"El producto no existe en esta sede."
          });
          continue;
        }
        const posibles=entradas.filter(e=>
          identificador(e.productoId)===productoId&&
          fechaDia(e.fecha)&&fechaDia(e.fecha)<=fechaVenta
        );
        if(!posibles.length)continue;
        const candidatos=[];
        const ids=[...new Set(posibles.map(e=>identificador(e.loteId)))];
        for(const loteId of ids){
          const lote=loteMap.get(loteId);
          if(!lote)continue;
          const ingresos=posibles.filter(e=>identificador(e.loteId)===loteId);
          const presentaciones=[...new Set(ingresos.map(e=>e.presentacionProduccion))];
          const presentacion=presentaciones.length===1?presentaciones[0]:null;
          const valida=PRESENTACIONES.includes(presentacion);
          candidatos.push({
            loteId,
            nombre:lote.nombre,
            fechaInicio:lote.fechaInicio,
            presentacionProduccion:valida?presentacion:null,
            requiereRevision:!valida
          });
        }
        if(!saldos.has(productoId)){
          saldos.set(productoId,await saldoInventario(producto,sede,session));
        }
        const general=saldos.get(productoId);
        pendientes.push({
          vendidoId:vendido._id,
          factura:vendido.factura,
          fecha:fechaVenta,
          sede,
          productoId,
          codigo:producto.codigo,
          descripcion:producto.descripcion,
          cantidad:vendido.cantidad,
          existenciaGeneral:general.stockReal,
          incidenciasInventario:general.incidencias||[],
          lotes:candidatos
        });
      }
      pendientes.sort((a,b)=>a.fecha.localeCompare(b.fecha)||a.factura-b.factura||a.codigo-b.codigo);
      resultado={
        ok:true,
        sede,
        fechaConsulta:new Date(),
        totalPendientes:pendientes.length,
        requiereConciliacion:pendientes.length>0||incidencias.length>0,
        pendientes,
        incidencias
      };
    },{
      readConcern:{level:"snapshot"},
      writeConcern:{w:"majority"}
    });
    return res.json(resultado);
  }catch(error){
    return responderError(res,error);
  }finally{
    if(session)await session.endSession();
  }
}
// VALIDAR SOLICITUD
function normalizarDetalles(detalles){
  if(!Array.isArray(detalles)||!detalles.length||detalles.length>100){
    throw fallo(400,"Seleccione entre una y cien ventas para conciliar.");
  }
  const ids=new Set();
  return detalles.map(d=>{
    if(!d||!idValido(d.vendidoId)||!idValido(d.loteId)){
      throw fallo(400,"La venta o el lote seleccionado no es válido.");
    }
    const vendidoId=d.vendidoId.toLowerCase();
    if(ids.has(vendidoId)){
      throw fallo(400,"No puede conciliar una venta dos veces.");
    }
    ids.add(vendidoId);
    const peso=gramos(d.cantidad);
    if(!Number.isSafeInteger(peso)||peso<=0){
      throw fallo(400,"La cantidad vendida no es válida.");
    }
    const presentacion=d.presentacionProduccion;
    if(!PRESENTACIONES.includes(presentacion)){
      throw fallo(400,"La presentación seleccionada no es válida.");
    }
    const cantidadPresentaciones=d.cantidadPresentaciones??null;
    if(presentacion==="SOLO_PESO"){
      if(cantidadPresentaciones!==null){
        throw fallo(400,"Este producto se controla únicamente por peso.");
      }
    }else if(!Number.isSafeInteger(cantidadPresentaciones)||cantidadPresentaciones<=0){
      throw fallo(400,"Indique las piezas o paquetes vendidos.");
    }
    return {
      vendidoId,
      loteId:d.loteId.toLowerCase(),
      cantidad:peso/1000,
      presentacionProduccion:presentacion,
      cantidadPresentaciones
    };
  }).sort((a,b)=>a.vendidoId.localeCompare(b.vendidoId));
}
// PROTEGER PERIODOS CERRADOS
async function comprobarPeriodo(fecha,sede,session){
  const inicio=new Date(`${fecha.slice(0,7)}-01T00:00:00.000Z`);
  const fin=new Date(inicio);
  fin.setUTCMonth(fin.getUTCMonth()+1);
  const filtro={
    ...filtroSedeStock(sede),
    cierre:"S",
    fecha:{$gte:inicio,$lt:fin}
  };
  if(await Entrada.exists(filtro).session(session)||await Salida.exists(filtro).session(session)){
    throw fallo(409,"El período tiene movimientos cerrados.");
  }
  const db=mongoose.connection.db;
  const cierre=await db.collection("cierresInventario").findOne({
    sede,
    anio:Number(fecha.slice(0,4)),
    mes:Number(fecha.slice(5,7))
  },{session});
  if(cierre){
    throw fallo(409,"El período tiene un cierre mensual de inventario.");
  }
  const apertura=await db.collection("aperturasStockInventario").findOne({
    sede,
    fechaOrigen:{$lte:new Date(`${fecha}T00:00:00.000Z`)},
    fechaBase:{$gt:new Date(`${fecha}T00:00:00.000Z`)}
  },{session});
  if(apertura){
    throw fallo(409,"El período ya fue trasladado a una apertura posterior.");
  }
}
// GUARDAR CONCILIACIÓN
export async function guardarConciliacionVentasPollos(req,res){
  let session;
  try{
    exigirAdministrador(req);
    const datos=req.body||{};
    const sede=validarSede(datos.sede);
    comprobarAcceso(req,sede);
    const motivo=typeof datos.motivo==="string"?datos.motivo.trim():"";
    if(!motivo||motivo.length>2000){
      throw fallo(400,"Indique el motivo de la conciliación.");
    }
    const claveOperacion=datos.claveOperacion;
    if(typeof claveOperacion!=="string"||!/^[a-zA-Z0-9_-]{16,100}$/.test(claveOperacion)){
      throw fallo(400,"La solicitud no tiene un identificador válido.");
    }
    const detalles=normalizarDetalles(datos.detalles);
    const usuario=req.usuarioCaja._id;
    const firma=createHash("sha256").update(JSON.stringify({
      sede,motivo,detalles
    })).digest("hex");
    session=await mongoose.startSession();
    let resultado;
    let repetida=false;
    await session.withTransaction(async()=>{
      repetida=false;
      const anterior=await ConciliacionPollos.findOne({
        usuario,claveOperacion
      }).session(session);
      if(anterior){
        if(anterior.firma!==firma){
          throw fallo(409,"El identificador ya fue utilizado con otros datos.");
        }
        resultado=anterior;
        repetida=true;
        return;
      }
      const lotesIds=[...new Set(detalles.map(d=>d.loteId))].sort();
      const lotes=new Map();
      for(const loteId of lotesIds){
        const lote=await LoteCrianza.findOneAndUpdate({
          _id:loteId,sede:"MONASTERIO",especie:"POLLOS"
        },{$inc:{__v:1}},{
          returnDocument:"after",session
        });
        if(!lote)throw fallo(404,"Uno de los lotes no existe.");
        lotes.set(loteId,lote);
      }
      const fechaInicial=[...lotes.values()].map(l=>fechaDia(l.fechaInicio)).sort()[0];
      if(!fechaInicial||fechaInicial>hoy()){
        throw fallo(409,"La fecha inicial del lote no es válida.");
      }
      const alcances=[];
      for(
        let cursor=new Date(`${fechaInicial}T00:00:00.000Z`);
        fechaDia(cursor)<=hoy();
        cursor.setUTCDate(cursor.getUTCDate()+1)
      ){
        alcances.push({fecha:fechaDia(cursor),sede});
      }
      await tocarDias(alcances,session);
      const auditoria=[];
      const verificaciones=new Map();
      const existenciasAntes=new Map();
      const productos=new Map();
      const periodos=new Set();
      for(const detalle of detalles){
        const vendido=await Vendidos.findOne({
          _id:detalle.vendidoId,
          ...filtroSedeStock(sede),
          loteId:null,
          descuentaInventario:{$ne:false}
        }).session(session);
        if(!vendido){
          throw fallo(409,"Una venta ya fue conciliada, modificada o no pertenece a esta sede.");
        }
        if(gramos(vendido.cantidad)!==gramos(detalle.cantidad)){
          throw fallo(409,"La cantidad de una venta cambió. Actualice el diagnóstico.");
        }
        const cabeceras=await Ventas.find({
          ...filtroSedeStock(sede),
          factura:vendido.factura
        }).session(session).lean();
        if(cabeceras.length!==1){
          throw fallo(409,"La factura no tiene una cabecera única.");
        }
        const venta=cabeceras[0];
        if(venta.estado==="CREDITO"||venta.tipoMovimiento==="OTRO_INGRESO"){
          throw fallo(409,"La operación no corresponde a una venta que descuente inventario.");
        }
        const fechaVenta=fechaDia(venta.fecha);
        if(!fechaVenta||fechaVenta>hoy()){
          throw fallo(409,"La fecha de la venta no es válida.");
        }
        const lote=lotes.get(detalle.loteId);
        if(fechaVenta<fechaDia(lote.fechaInicio)){
          throw fallo(409,"La venta es anterior al inicio del lote.");
        }
        if(!periodos.has(fechaVenta)){
          await comprobarPeriodo(fechaVenta,sede,session);
          periodos.add(fechaVenta);
        }
        const producto=await Producto.findOne({
          _id:vendido.productoId,
          ...filtroSedeStock(sede)
        }).session(session).lean();
        if(!producto){
          throw fallo(404,"El producto no existe en esta sede.");
        }
        const productoId=String(producto._id);
        productos.set(productoId,producto);
        if(!existenciasAntes.has(productoId)){
          const general=await saldoInventario(producto,sede,session);
          if(!Number.isSafeInteger(gramos(general.stockReal))||general.stockReal<0||general.incidencias?.length){
            throw fallo(409,`Revise primero la existencia general de ${producto.descripcion}.`);
          }
          existenciasAntes.set(productoId,gramos(general.stockReal));
        }
        const finVenta=new Date(`${fechaVenta}T00:00:00.000Z`);
        finVenta.setUTCDate(finVenta.getUTCDate()+1);
        const ingresos=await Entrada.find({
          ...filtroSedeStock(sede),
          loteId:lote._id,
          productoId:producto._id,
          fecha:{$lt:finVenta}
        }).session(session).lean();
        if(!ingresos.length){
          throw fallo(409,`${producto.descripcion} no tenía producción registrada en ese lote para la fecha de venta.`);
        }
        if(ingresos.some(e=>e.presentacionProduccion!==detalle.presentacionProduccion)){
          throw fallo(409,`La presentación de ${producto.descripcion} no coincide con el lote.`);
        }
        const antes=estadoVendido(vendido);
        vendido.loteId=lote._id;
        vendido.presentacionProduccion=detalle.presentacionProduccion;
        vendido.cantidadPresentaciones=detalle.cantidadPresentaciones;
        await vendido.save({session});
        auditoria.push({
          vendidoId:vendido._id,
          factura:vendido.factura,
          fechaVenta:venta.fecha,
          productoId:producto._id,
          codigo:producto.codigo,
          descripcion:producto.descripcion,
          cantidad:vendido.cantidad,
          loteId:lote._id,
          presentacionProduccion:detalle.presentacionProduccion,
          cantidadPresentaciones:detalle.cantidadPresentaciones,
          antes,
          despues:estadoVendido(vendido)
        });
        const clave=`${detalle.loteId}:${productoId}`;
        const previa=verificaciones.get(clave);
        verificaciones.set(clave,{
          loteId:lote._id,
          productoId,
          descripcion:producto.descripcion,
          fecha:previa&&previa.fecha<fechaVenta?previa.fecha:fechaVenta
        });
      }
      // VALIDAR TODOS LOS SALDOS ANTES DE CONFIRMAR
      for(const revision of verificaciones.values()){
        const filas=await consultarSaldoLote(
          revision.loteId,sede,revision.fecha,session
        );
        const saldo=filas.find(f=>f.productoId===revision.productoId);
        if(!saldo||saldo.bloqueos?.length||saldo.disponibleKg===null||saldo.disponibleKg<0){
          throw fallo(409,`${revision.descripcion}: ${saldo?.bloqueos?.join(" ")||"No se pudo comprobar el saldo del lote."}`);
        }
      }
      // COMPROBAR QUE EL INVENTARIO GENERAL NO CAMBIÓ
      for(const [productoId,producto] of productos){
        const general=await saldoInventario(producto,sede,session);
        if(general.incidencias?.length||gramos(general.stockReal)!==existenciasAntes.get(productoId)){
          throw fallo(409,`La conciliación alteraría la existencia general de ${producto.descripcion}.`);
        }
      }
      const registros=await ConciliacionPollos.create([{
        fecha:new Date(),
        sede,
        tipo:"VINCULAR_VENTAS",
        usuario,
        motivo,
        claveOperacion,
        firma,
        detalles:auditoria
      }],{session,ordered:true});
      resultado=registros[0];
    },{
      readConcern:{level:"snapshot"},
      writeConcern:{w:"majority"}
    });
    return res.status(repetida?200:201).json({
      ok:true,
      repetida,
      mensaje:repetida?"Esta conciliación ya estaba registrada.":"Ventas conciliadas correctamente sin modificar el inventario general.",
      conciliacion:resultado
    });
  }catch(error){
    return responderError(res,error);
  }finally{
    if(session)await session.endSession();
  }
}