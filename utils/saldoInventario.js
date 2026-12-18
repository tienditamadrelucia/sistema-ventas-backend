import mongoose from "mongoose";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import Vendidos from "../models/dbVendidos.js";
import Ventas from "../models/dbVentas.js";
import {fallo} from "./controlCaja.js";

export const filtroSedeStock=sede=>sede==="MONASTERIO"
  ?{sede}
  :{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};

const prioridadBase={
  CIERRE_MENSUAL:3,
  APERTURA_APLICADA:2,
  INVENTARIO_FISICO:1
};

function fechaValida(valor){
  if(valor==null)return null;
  const fecha=new Date(valor);
  return Number.isFinite(fecha.getTime())?fecha:null;
}

// =========================================================
// MOVIMIENTOS DE INVENTARIO ORIGINADOS POR VENTAS
// =========================================================
export async function movimientosVentaInventario(productoId,sede,session,opciones={}){
  if(!["TIENDITA","MONASTERIO"].includes(sede)){
    throw fallo(400,"Sede inválida.");
  }
  const desde=opciones.desde!=null?fechaValida(opciones.desde):null;
  const hasta=opciones.hasta!=null?fechaValida(opciones.hasta):null;
  if((opciones.desde!=null&&!desde)||(opciones.hasta!=null&&!hasta)){
    throw fallo(400,"Fecha de inventario inválida.");
  }
  if(productoId==null&&opciones.todosProductos!==true){
    throw fallo(400,"Producto inválido.");
  }
  const condiciones=[filtroSedeStock(sede)];
  if(!opciones.incluirCreditos){
    condiciones.push({$or:[
      {descuentaInventario:{$ne:false}},
      {entregasPedido:{$exists:true,$ne:[]}}
    ]});
  }
  const filtro={$and:condiciones};
  if(productoId!=null)filtro.productoId=productoId;
  if(opciones.excluirFactura!=null)filtro.factura={$ne:opciones.excluirFactura};

  // =======================================================
  // CONSULTAR VENTAS Y FACTURAS
  // =======================================================
  const vendidos=await Vendidos.aggregate([
    {$match:filtro},
    {$lookup:{
      from:Ventas.collection.name,
      let:{numero:"$factura"},
      pipeline:[
        {$match:{
          ...filtroSedeStock(sede),
          $expr:{$eq:["$factura","$$numero"]}
        }},
        {$project:{fecha:1,tipoMovimiento:1,estado:1}}
      ],
      as:"cabeceras"
    }},
    {$project:{
      productoId:1,cantidad:1,factura:1,
      descuentaInventario:1,entregasPedido:1,cabeceras:1
    }}
  ]).session(session||null);
  const movimientos=[],creditos=[],incidencias=[];
  const enRango=f=>(!desde||f>=desde)&&(!hasta||f<hasta);

  // =======================================================
  // CLASIFICAR MOVIMIENTOS
  // =======================================================
  for(const vendido of vendidos){
    const error=mensaje=>incidencias.push(`Factura ${vendido.factura}: ${mensaje}`);
    if(vendido.cabeceras.length!==1){
      error("no tiene una cabecera única.");
      continue;
    }
    const venta=vendido.cabeceras[0];
    const fecha=fechaValida(venta.fecha);
    if(!fecha){
      error("fecha de factura inválida.");
      continue;
    }
    if(venta.tipoMovimiento&&venta.tipoMovimiento!=="VENTA"){
      if(opciones.incluirCreditos&&enRango(fecha)){
        error("ingreso que no es venta con productos asociados.");
      }
      continue;
    }
    const entregas=vendido.entregasPedido??[];
    if(!Array.isArray(entregas)){
      error("el registro de entregas no es válido.");
      continue;
    }
    if(!entregas.length&&!enRango(fecha))continue;
    if(!["CONTADO","CREDITO"].includes(venta.estado)){
      error("estado de factura inválido.");
      continue;
    }
    if(!Number.isFinite(vendido.cantidad)||vendido.cantidad<0){
      error("cantidad vendida inválida.");
      continue;
    }
    const datos={
      vendidoId:vendido._id,
      factura:vendido.factura,
      productoId:vendido.productoId
    };

    // CRÉDITOS INFORMATIVOS
    if(opciones.incluirCreditos&&venta.estado==="CREDITO"&&enRango(fecha)){
      creditos.push({
        ...datos,_id:vendido._id,fecha,cantidad:vendido.cantidad
      });
    }

    // =====================================================
    // ENTREGAS DE PEDIDOS
    // =====================================================
    if(entregas.length){
      if(vendido.descuentaInventario!==false||vendido.cantidad<=0){
        error("la venta tiene un descuento de inventario inconsistente.");
        continue;
      }
      const eventos=new Set(),pedidos=new Set(),filas=[];
      let total=0,invalida=false;
      for(const e of entregas){
        const f=fechaValida(e.fecha);
        if(!e._id||!e.pedidoId||!e.eventoEntrega||!f||
          !Number.isFinite(e.cantidad)||e.cantidad<=0||
          eventos.has(e.eventoEntrega)){
          invalida=true;
          break;
        }
        eventos.add(e.eventoEntrega);
        pedidos.add(String(e.pedidoId));
        total+=e.cantidad;
        if(enRango(f)){
          filas.push({
            ...datos,
            _id:e._id,
            pedidoId:e.pedidoId,
            fecha:f,
            cantidad:e.cantidad,
            origen:"Entrega de pedido"
          });
        }
      }
      if(invalida||pedidos.size!==1||total-vendido.cantidad>0.000001){
        error("las entregas no coinciden con la cantidad facturada.");
        continue;
      }
      movimientos.push(...filas);
      continue;
    }

    // =====================================================
    // VENTAS NORMALES
    // =====================================================
    if(vendido.descuentaInventario===false||
      venta.estado==="CREDITO"||!enRango(fecha))continue;
    movimientos.push({
      ...datos,
      _id:vendido._id,
      fecha,
      cantidad:vendido.cantidad,
      origen:"Vendidos"
    });
  }
  return {movimientos,creditos,incidencias};
}

// CALCULAR EXISTENCIAS DESDE LA BASE DE INVENTARIO VIGENTE
export async function saldoInventario(producto,sede,session,opciones={}){
  if(!["TIENDITA","MONASTERIO"].includes(sede)){
    throw fallo(400,"Sede inválida.");
  }
  const hasta=opciones.hasta!=null?fechaValida(opciones.hasta):null;
  if(opciones.hasta!=null&&!hasta){
    throw fallo(400,"Fecha de inventario inválida.");
  }
  const db=mongoose.connection.db;
  const opcionesMongo={session:session||undefined};

  // APERTURAS DE INVENTARIO
  const aperturas=await db.collection("aperturasStockInventario").find({
    productoId:producto._id,sede
  },opcionesMongo).toArray();
  const bases=[];
  for(const apertura of aperturas){
    bases.push({
      fecha:new Date(apertura.fechaBase),
      stock:apertura.stockInicial,
      origen:"APERTURA_APLICADA"
    });
    bases.push({
      fecha:new Date(apertura.fechaOrigen),
      stock:apertura.stockOrigen,
      origen:"INVENTARIO_FISICO"
    });
  }

  // CIERRES MENSUALES
  const cierres=await db.collection("cierresInventario").find({
    sede,"detalles.productoId":producto._id
  },opcionesMongo).toArray();
  for(const cierre of cierres){
    const detalle=cierre.detalles.find(
      fila=>String(fila.productoId)===String(producto._id)
    );
    if(detalle){
      bases.push({
        fecha:new Date(cierre.fechaFin),
        stock:detalle.stockFinal,
        origen:"CIERRE_MENSUAL"
      });
    }
  }
  for(const base of bases){
    if(!Number.isFinite(base.fecha.getTime())){
      throw fallo(409,"Existe una apertura de inventario con fecha inválida.");
    }
  }
  const aplicables=bases
    .filter(base=>!hasta||base.fecha<=hasta)
    .sort((a,b)=>b.fecha-a.fecha||
      prioridadBase[b.origen]-prioridadBase[a.origen]);

  let stockInicial=Number(producto.stock??0);
  let desde=null;
  let origenBase="STOCK_PRODUCTO";

  if(aplicables.length){
    const elegida=aplicables[0];
    const iguales=aplicables.filter(b=>
      b.fecha.getTime()===elegida.fecha.getTime()&&
      b.origen===elegida.origen
    );
    if(iguales.some(b=>b.stock!==elegida.stock)){
      throw fallo(409,"Existen bases de inventario contradictorias para este producto.");
    }
    stockInicial=elegida.stock;
    desde=elegida.fecha;
    origenBase=elegida.origen;
  }else if(aperturas.length){
    const primera=[...aperturas].sort(
      (a,b)=>new Date(a.fechaBase)-new Date(b.fechaBase)
    )[0];
    stockInicial=primera.stockAnterior;
    origenBase="STOCK_ANTERIOR";
  }
  if(typeof stockInicial!=="number"||!Number.isFinite(stockInicial)){
    throw fallo(409,"El stock inicial del producto no es válido.");
  }

  // FILTRAR MOVIMIENTOS POSTERIORES A LA BASE
  const fechas={
    ...(desde?{$gte:desde}:{}),
    ...(hasta?{$lt:hasta}:{})
  };
  const filtro={
    productoId:producto._id,
    ...filtroSedeStock(sede),
    ...(Object.keys(fechas).length?{fecha:fechas}:{})
  };
  const entradas=await Entrada.find(filtro)
    .select("cantidad").session(session||null).lean();
  const salidas=await Salida.find(filtro)
    .select("cantidad").session(session||null).lean();

  // VENTAS NORMALES Y ENTREGAS DE PEDIDOS
  const {movimientos,incidencias}=await movimientosVentaInventario(
    producto._id,sede,session,{
      desde,
      hasta,
      excluirFactura:opciones.excluirFactura
    }
  );

  function sumar(lista){
    return lista.reduce((suma,fila)=>{
      if(typeof fila.cantidad!=="number"||
        !Number.isFinite(fila.cantidad)){
        throw fallo(409,"Hay cantidades inválidas en el inventario del producto.");
      }
      return suma+fila.cantidad;
    },0);
  }

  const totalEntradas=sumar(entradas);
  const totalSalidas=sumar(salidas);
  const totalVentas=sumar(movimientos);
  const existencia=stockInicial+totalEntradas-totalSalidas-totalVentas;

  return {
    stockInicial,
    fechaBase:desde,
    origenBase,
    totalEntradas,
    totalSalidas,
    totalVentas,
    stockReal:incidencias.length?null:existencia,
    incidencias
  };
}