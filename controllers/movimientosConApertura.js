import mongoose from "mongoose";
import Producto from "../models/Producto.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import {
  saldoInventario,
  filtroSedeStock,
  movimientosVentaInventario
} from "../utils/saldoInventario.js";
import {fallo} from "../utils/controlCaja.js";

export async function movimientosConApertura(req,res){
  try{
    const sede=req.query.sede||"TIENDITA";
    if(!["TIENDITA","MONASTERIO"].includes(sede)){
      throw fallo(400,"Sede inválida.");
    }
    if(!/^[a-f\d]{24}$/i.test(req.params.productoId)){
      throw fallo(400,"Producto inválido.");
    }
    function convertir(valor){
      if(typeof valor!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(valor)){
        throw fallo(400,"Seleccione las fechas.");
      }
      const fecha=new Date(valor+"T00:00:00.000Z");
      if(!Number.isFinite(fecha.getTime())||
        fecha.toISOString().slice(0,10)!==valor){
        throw fallo(400,"Fecha inválida.");
      }
      return fecha;
    }

    const inicio=convertir(req.query.fechaInicio);
    const fin=convertir(req.query.fechaFin);
    if(inicio>fin){
      throw fallo(400,"Rango de fechas inválido.");
    }
    fin.setUTCDate(fin.getUTCDate()+1);

    const producto=await Producto.findOne({
      _id:new mongoose.Types.ObjectId(req.params.productoId),
      ...filtroSedeStock(sede)
    }).lean();
    if(!producto){
      throw fallo(404,"Producto no encontrado en esta sede.");
    }

    // SALDO ANTERIOR AL PERÍODO CONSULTADO
    const previo=await saldoInventario(producto,sede,null,{
      hasta:inicio
    });
    if(previo.stockReal===null){
      throw fallo(409,"No se pudo confirmar el saldo anterior: hay facturas pendientes de revisión.");
    }

    // ENTRADAS Y SALIDAS REALES
    const filtro={
      productoId:producto._id,
      ...filtroSedeStock(sede),
      fecha:{$gte:inicio,$lt:fin}
    };
    const entradas=await Entrada.find(filtro).lean();
    const salidas=await Salida.find(filtro).lean();

    // VENTAS NORMALES Y ENTREGAS FACTURADAS
    const ventas=await movimientosVentaInventario(
      producto._id,sede,null,{
        desde:inicio,
        hasta:fin
      }
    );
    if(ventas.incidencias.length){
      throw fallo(409,"Hay facturas pendientes de revisión: "+
        ventas.incidencias.slice(0,5).join(" "));
    }

    const movimientos=[
      ...entradas.map(fila=>({
        _id:fila._id,
        tipo:"ENTRADA",
        fecha:fila.fecha,
        cantidad:fila.cantidad,
        observacion:fila.observacion||"",
        origen:"Entradas"
      })),
      ...salidas.map(fila=>({
        _id:fila._id,
        tipo:"SALIDA",
        fecha:fila.fecha,
        cantidad:fila.cantidad,
        observacion:fila.observacion||"",
        origen:"Salidas"
      })),
      ...ventas.movimientos.map(fila=>({
        _id:fila._id,
        vendidoId:fila.vendidoId,
        tipo:"VENTA",
        fecha:fila.fecha,
        cantidad:fila.cantidad,
        factura:fila.factura,
        codigo:producto.codigo,
        producto:producto.descripcion,
        ...(fila.pedidoId?{pedidoId:fila.pedidoId}:{}),
        origen:fila.origen
      }))
    ];

    // ORDENAR MOVIMIENTOS
    const orden={ENTRADA:0,SALIDA:1,VENTA:2};
    movimientos.sort((a,b)=>
      new Date(a.fecha)-new Date(b.fecha)||
      orden[a.tipo]-orden[b.tipo]||
      String(a._id).localeCompare(String(b._id))
    );

    return res.json({
      ok:true,
      stockInicial:previo.stockReal,
      movimientos
    });
  }catch(error){
    console.error("Error consultando movimientos:",error);
    return res.status(error.estado||500).json({
      ok:false,
      mensaje:error.estado
        ?error.message
        :"No se pudieron consultar los movimientos."
    });
  }
}