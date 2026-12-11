import mongoose from "mongoose";
import LoteCrianza from "../models/LoteCrianza.js";
import Entrada from "../models/Entrada.js";
import Producto from "../models/Producto.js";
import Vendidos from "../models/dbVendidos.js";
import Ventas from "../models/dbVentas.js";
import {comprobarAcceso,exigirAdministrador,validarSede,diaComercial,fallo} from "../utils/controlCaja.js";
import {saldoInventario,filtroSedeStock} from "../utils/saldoInventario.js";
const identificador=v=>String(v||"");
const fechaDia=v=>{
  if(!v)return "";
  const f=new Date(v);
  return Number.isFinite(f.getTime())?f.toISOString().slice(0,10):"";
};
function responderError(res,error){
  console.error("Conciliación de pollos:",error);
  return res.status(error.estado||500).json({
    ok:false,
    mensaje:error.estado?error.message:"No se pudo consultar la conciliación de pollos."
  });
}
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
          const valida=["PIEZA","PAQUETE_DOS","SOLO_PESO"].includes(presentacion);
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