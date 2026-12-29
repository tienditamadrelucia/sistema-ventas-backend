import mongoose from "mongoose";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import Vendidos from "../models/dbVendidos.js";
import Ventas from "../models/dbVentas.js";
import {fallo} from "./controlCaja.js";

// =========================================================
// FUNCIONES AUXILIARES
// =========================================================
export const filtroSedeStock=sede=>sede==="MONASTERIO"?{sede}:{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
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
  if(!["TIENDITA","MONASTERIO"].includes(sede))throw fallo(400,"Sede inválida.");
  const desde=opciones.desde!=null?fechaValida(opciones.desde):null;
  const hasta=opciones.hasta!=null?fechaValida(opciones.hasta):null;
  if((opciones.desde!=null&&!desde)||(opciones.hasta!=null&&!hasta)){
    throw fallo(400,"Fecha de inventario inválida.");
  }
  if(productoId==null&&opciones.todosProductos!==true)throw fallo(400,"Producto inválido.");
  const condiciones=[filtroSedeStock(sede)];
  if(!opciones.incluirCreditos)condiciones.push({$or:[
    {descuentaInventario:{$ne:false}},
    {entregasPedido:{$exists:true,$ne:[]}}
  ]});
  const filtro={$and:condiciones};
  if(productoId!=null)filtro.productoId=productoId;
  if(opciones.excluirFactura!=null)filtro.factura={$ne:opciones.excluirFactura};

  // CONSULTAR PRODUCTOS VENDIDOS Y CABECERAS DE FACTURAS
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

  // VALIDAR FACTURAS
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

    // VENTAS A CRÉDITO: INFORMACIÓN SIN DUPLICAR DESCUENTOS
    if(opciones.incluirCreditos&&venta.estado==="CREDITO"&&enRango(fecha)){
      creditos.push({...datos,_id:vendido._id,fecha,cantidad:vendido.cantidad});
    }

    // ENTREGAS DE UNO O VARIOS PEDIDOS
    if(entregas.length){
      if(vendido.descuentaInventario!==false||vendido.cantidad<=0){
        error("la venta tiene un descuento de inventario inconsistente.");
        continue;
      }
      const eventos=new Set(),filas=[];
      let total=0,invalida=false;
      for(const e of entregas){
        const f=fechaValida(e.fecha);
        if(!e._id||!e.pedidoId||!e.eventoEntrega||!f||
          !Number.isFinite(e.cantidad)||e.cantidad<=0||eventos.has(e.eventoEntrega)){
          invalida=true;
          break;
        }
        eventos.add(e.eventoEntrega);
        total+=e.cantidad;
        if(enRango(f))filas.push({
          ...datos,
          _id:e._id,
          pedidoId:e.pedidoId,
          fecha:f,
          cantidad:e.cantidad,
          origen:"Entrega de pedido"
        });
      }
      if(invalida||total-vendido.cantidad>0.000001){
        error("las entregas no coinciden con la cantidad facturada.");
        continue;
      }
      movimientos.push(...filas);
      continue;
    }

    // VENTAS NORMALES: CONSERVAR DESCUENTOS HISTÓRICOS
    if(vendido.descuentaInventario===false||venta.estado==="CREDITO"||!enRango(fecha))continue;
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

// =========================================================
// CALCULAR EXISTENCIAS DESDE LA APERTURA VIGENTE
// =========================================================
export async function saldoInventario(producto,sede,session,opciones={}){
  if(!["TIENDITA","MONASTERIO"].includes(sede))throw fallo(400,"Sede inválida.");
  const hasta=opciones.hasta!=null?fechaValida(opciones.hasta):null;
  if(opciones.hasta!=null&&!hasta)throw fallo(400,"Fecha de inventario inválida.");
  const db=mongoose.connection.db;
  const opcionesMongo={session:session||undefined};

  // CONSULTAR APERTURAS DE INVENTARIO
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

  // CONSULTAR CIERRES MENSUALES
  const cierres=await db.collection("cierresInventario").find({
    sede,"detalles.productoId":producto._id
  },opcionesMongo).toArray();
  for(const cierre of cierres){
    const detalle=cierre.detalles.find(fila=>String(fila.productoId)===String(producto._id));
    if(detalle)bases.push({
      fecha:new Date(cierre.fechaFin),
      stock:detalle.stockFinal,
      origen:"CIERRE_MENSUAL"
    });
  }

  // VALIDAR BASES DE INVENTARIO
  for(const base of bases){
    if(!Number.isFinite(base.fecha.getTime())){
      throw fallo(409,"Existe una apertura de inventario con fecha inválida.");
    }
  }
  const aplicables=bases.filter(base=>!hasta||base.fecha<=hasta)
    .sort((a,b)=>b.fecha-a.fecha||prioridadBase[b.origen]-prioridadBase[a.origen]);
  let stockInicial=Number(producto.stock??0);
  let desde=null;
  let origenBase="STOCK_PRODUCTO";

  // DETERMINAR SALDO INICIAL
  if(aplicables.length){
    const elegida=aplicables[0];
    const iguales=aplicables.filter(b=>b.fecha.getTime()===elegida.fecha.getTime()&&b.origen===elegida.origen);
    if(iguales.some(b=>b.stock!==elegida.stock)){
      throw fallo(409,"Existen bases de inventario contradictorias para este producto.");
    }
    stockInicial=elegida.stock;
    desde=elegida.fecha;
    origenBase=elegida.origen;
  }else if(aperturas.length){
    const primera=[...aperturas].sort((a,b)=>new Date(a.fechaBase)-new Date(b.fechaBase))[0];
    stockInicial=primera.stockAnterior;
    origenBase="STOCK_ANTERIOR";
  }
  if(typeof stockInicial!=="number"||!Number.isFinite(stockInicial)){
    throw fallo(409,"El stock inicial del producto no es válido.");
  }

  // FILTRAR MOVIMIENTOS POR FECHA Y SEDE
  const fechas={
    ...(desde?{$gte:desde}:{}),
    ...(hasta?{$lt:hasta}:{})
  };
  const filtro={
    productoId:producto._id,
    ...filtroSedeStock(sede),
    ...(Object.keys(fechas).length?{fecha:fechas}:{})
  };

  // CONSULTAR ENTRADAS
  const entradas=await Entrada.find(filtro)
    .select("cantidad").session(session||null).lean();

  // CONSULTAR SALIDAS NO CORRESPONDIENTES A VENTAS
  const salidas=await Salida.find(filtro)
    .select("cantidad").session(session||null).lean();

  // CONSULTAR VENTAS Y ENTREGAS FACTURADAS
  const {movimientos,incidencias}=await movimientosVentaInventario(
    producto._id,sede,session,{
      desde,hasta,
      excluirFactura:opciones.excluirFactura
    }
  );

  // CALCULAR TOTALES
  function sumar(lista){
    return lista.reduce((suma,fila)=>{
      if(typeof fila.cantidad!=="number"||!Number.isFinite(fila.cantidad)){
        throw fallo(409,"Hay cantidades inválidas en el inventario del producto.");
      }
      return suma+fila.cantidad;
    },0);
  }
  const totalEntradas=sumar(entradas);
  const totalSalidas=sumar(salidas);
  const totalVentas=sumar(movimientos);
  const existencia=stockInicial+totalEntradas-totalSalidas-totalVentas;

  // DEVOLVER EXISTENCIA REAL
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

// =========================================================
// VALIDAR EXISTENCIAS PARA UN DESCUENTO RETROACTIVO
// =========================================================
export async function comprobarDescuentoRetroactivo(producto,sede,fecha,cantidad,session){
  const inicio=fechaValida(fecha);
  if(!inicio||!Number.isFinite(cantidad)||cantidad<=0){
    throw fallo(400,"Datos de descuento retroactivo inválidos.");
  }
  const hoy=new Date(new Intl.DateTimeFormat("sv-SE",{
    timeZone:"America/Caracas",
    year:"numeric",month:"2-digit",day:"2-digit"
  }).format(new Date())+"T00:00:00.000Z");
  if(inicio>hoy)throw fallo(400,"La fecha de entrega no puede ser futura.");
  for(let dia=new Date(inicio);dia<=hoy;dia.setUTCDate(dia.getUTCDate()+1)){
    const hasta=new Date(dia.getTime()+86400000);
    const saldo=await saldoInventario(producto,sede,session,{hasta});
    const fechaRevision=dia.toISOString().slice(0,10);
    if(saldo.stockReal===null||!Number.isFinite(saldo.stockReal)){
      throw fallo(409,`No se pudo verificar el inventario de ${producto.descripcion} al ${fechaRevision}.`);
    }
    if(saldo.fechaBase&&saldo.fechaBase>inicio){
      throw fallo(409,"Existe una base de inventario posterior a la entrega. Requiere conciliación administrativa.");
    }
    if(saldo.stockReal-cantidad< -0.000001){
      throw fallo(409,`La entrega dejaría existencias negativas de ${producto.descripcion} al ${fechaRevision}. Disponible: ${saldo.stockReal}.`);
    }
  }
}