import mongoose from "mongoose";
import {createHash} from "node:crypto";
import {saldoInventario,movimientosVentaInventario} from "../utils/saldoInventario.js";
import Gastos from "../models/dbGastos.js";
import Entrada from "../models/Entrada.js";
import Producto from "../models/Producto.js";
import Salidas from "../models/dbSalidas.js";
import {comprobarAcceso,diaComercial,fallo,responderFallo} from "../utils/controlCaja.js";
import {calcularImportesCompra,normalizarCargos} from "../utils/calculoCompraReventa.js";

const porSede=sede=>sede==="MONASTERIO"?{sede}:{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
const redondear=(numero,decimales=6)=>{
  const factor=10**decimales;
  return Math.round((numero+Number.EPSILON)*factor)/factor;
};

function numeroPositivo(valor,nombre){
  if(typeof valor!=="number"||!Number.isFinite(valor)||valor<=0){
    throw fallo(400,`${nombre} debe ser un número mayor que cero.`);
  }
  return valor;
}

function firmaCompra(datos){
  return JSON.stringify({
    fecha:diaComercial(datos.fecha),
    sede:datos.sede,
    descripcion:datos.descripcion,
    moneda:datos.moneda,
    numeroRecibo:datos.numeroRecibo||"",
    cajaChica:datos.cajaChica,
    tasaCambio:datos.tasaCambio,
    cargos:normalizarCargos(datos.cargos),
    detalles:datos.detalles.map(d=>({
      productoId:String(d.productoId),
      cantidad:d.cantidad,
      costoUnitarioMoneda:d.costoUnitarioMoneda
    })).sort((a,b)=>a.productoId.localeCompare(b.productoId))
  });
}

// CONSULTAR EL ORDEN REAL DE LOS MOVIMIENTOS
async function comprobarFechaCompra(producto,fecha,sede,session,rol){
  const productoId=producto._id;
  const nombre=`${producto.codigo??""} - ${producto.descripcion}`;
  const finDia=new Date(fecha);
  finDia.setUTCDate(finDia.getUTCDate()+1);
  const filtro={productoId,fecha:{$gte:finDia},...porSede(sede)};
  const entradaPosterior=await Entrada.exists(filtro).session(session);
  const salidaPosterior=await Salidas.exists(filtro).session(session);
  if(entradaPosterior||salidaPosterior){
    throw fallo(409,`${nombre}: hay entradas o salidas posteriores a la fecha de compra. Revise esos movimientos antes de regularizar el costo.`);
  }

  // VENTAS NORMALES Y ENTREGAS DE PEDIDOS
  const consulta=await movimientosVentaInventario(
    productoId,sede,session,{desde:fecha}
  );
  if(consulta.incidencias.length){
    throw fallo(409,`${nombre}: hay ventas pendientes de revisión. ${consulta.incidencias.slice(0,5).join(" ")}`);
  }
  const ventas=new Map();
  for(const fila of consulta.movimientos){
    const fechaVenta=new Date(fila.fecha);
    if(!Number.isFinite(fechaVenta.getTime())||
      typeof fila.cantidad!=="number"||
      !Number.isFinite(fila.cantidad)||fila.cantidad<=0){
      throw fallo(409,`${nombre}: hay ventas con fecha o cantidad inválida.`);
    }

    // AGRUPAR POR FACTURA Y FECHA EFECTIVA DE ENTREGA
    const clave=`${productoId}:${fila.factura}:${diaComercial(fechaVenta)}`;
    const anterior=ventas.get(clave);
    const cantidad=redondear((anterior?.cantidad||0)+fila.cantidad,3);
    if(!Number.isFinite(cantidad)||cantidad<=0){
      throw fallo(409,`${nombre}: no se pudo verificar la cantidad vendida.`);
    }
    ventas.set(clave,{
      clave,
      productoId:String(productoId),
      codigo:producto.codigo,
      descripcion:producto.descripcion,
      factura:fila.factura,
      fecha:fechaVenta.toISOString(),
      cantidad
    });
  }

  const ordenadas=[...ventas.values()].sort((a,b)=>a.clave.localeCompare(b.clave));
  const mismoDia=ordenadas.filter(v=>new Date(v.fecha)<finDia);
  const posteriores=ordenadas.filter(v=>new Date(v.fecha)>=finDia);
  if(posteriores.length&&rol!=="ADMINISTRADOR"){
    throw fallo(403,`${nombre}: hay ventas de días posteriores a la compra. La regularización corresponde a la administradora.`);
  }
  let otrosMovimientosMismoDia=false;
  if(mismoDia.length||posteriores.length){
    const filtroMismoDia={
      productoId,fecha:{$gte:fecha,$lt:finDia},...porSede(sede)
    };
    const entrada=await Entrada.exists(filtroMismoDia).session(session);
    const salida=await Salidas.exists(filtroMismoDia).session(session);
    otrosMovimientosMismoDia=Boolean(entrada||salida);
  }
  return {mismoDia,posteriores,otrosMovimientosMismoDia};
}

// VINCULAR CONFIRMACIÓN CON LAS VENTAS CONSULTADAS
function resolverOrdenVentas(req,solicitud,planes){
  const ventas=planes.flatMap(p=>p.movimientos.mismoDia)
    .sort((a,b)=>a.clave.localeCompare(b.clave));
  const autorizacion=req.body?.confirmacionOrdenVentas;
  const esAdministrador=req.usuarioCaja?.rol==="ADMINISTRADOR";
  if(!ventas.length){
    if(autorizacion!=null){
      throw fallo(409,"Las ventas a confirmar cambiaron. Consulte la compra y vuelva a intentarlo.");
    }
    return {posteriores:new Set(),motivo:null,revision:null};
  }

  const revision=createHash("sha256").update(JSON.stringify({
    usuario:String(req.usuarioCaja._id),
    claveOperacion:req.body.claveOperacion,
    firma:firmaCompra(solicitud),
    productos:planes.map(p=>({
      productoId:String(p.producto._id),
      existencias:p.existencias,
      costoAnterior:p.costoAnterior,
      movimientos:p.movimientos
    })).sort((a,b)=>a.productoId.localeCompare(b.productoId))
  })).digest("hex");

  if(!autorizacion||autorizacion.revision!==revision){
    return {advertencia:{
      ok:false,
      codigo:"CONFIRMAR_ORDEN_VENTAS_COMPRA",
      error:"Hay ventas del mismo día de la compra. Confirme cuáles se realizaron después de recibir la mercancía.",
      mensaje:"Hay ventas del mismo día de la compra. Confirme cuáles se realizaron después de recibir la mercancía.",
      fecha:diaComercial(solicitud.fecha),
      sede:solicitud.sede,
      revision,
      ventas,
      esAdministrador
    }};
  }

  if(!Array.isArray(autorizacion.posteriores)||
    typeof autorizacion.motivo!=="string"||
    !autorizacion.motivo.trim()||
    autorizacion.motivo.trim().length>500){
    throw fallo(400,"Confirme el orden de las ventas e indique el motivo (hasta 500 caracteres).");
  }

  const permitidas=new Set(ventas.map(v=>v.clave));
  if(autorizacion.posteriores.some(c=>typeof c!=="string"||!permitidas.has(c))||
    new Set(autorizacion.posteriores).size!==autorizacion.posteriores.length){
    throw fallo(400,"Hay facturas inválidas o repetidas en la confirmación.");
  }
  const posteriores=new Set(autorizacion.posteriores);
  if(posteriores.size&&!esAdministrador){
    throw fallo(403,"Solo la administradora puede autorizar ventas posteriores a la compra.");
  }
  return {posteriores,motivo:autorizacion.motivo.trim(),revision};
}

// CALCULAR COSTO PROMEDIO
function calcularPromedioCompra(existencias,vendidosPosteriores,cantidadCompra,costoAnterior,costoTotalUSD){
  const base=redondear(existencias+vendidosPosteriores,3);
  const saldoFinal=redondear(existencias+cantidadCompra,3);
  if(!Number.isFinite(base)||base<0||
    !Number.isFinite(saldoFinal)||saldoFinal<0){
    throw fallo(409,"Revise las existencias: la compra no corrige los saldos negativos del producto.");
  }
  const costoNuevo=redondear(costoTotalUSD/cantidadCompra);
  if(!Number.isFinite(costoNuevo)||costoNuevo<=0){
    throw fallo(400,"El costo de la nueva compra es inválido.");
  }
  const costoBase=Number.isFinite(costoAnterior)&&costoAnterior>0
    ?costoAnterior:costoNuevo;
  const promedio=redondear(
    (base*costoBase+costoTotalUSD)/(base+cantidadCompra)
  );
  if(!Number.isFinite(promedio)||promedio<=0){
    throw fallo(409,"No se pudo calcular un costo promedio válido.");
  }
  return promedio;
}

// GUARDAR COMPRA PARA REVENTA
export async function guardarCompraReventa(req,res){
  try{
    const session=req.cajaMongo;
    if(!session?.inTransaction()){
      throw fallo(500,"Falta la protección transaccional de la compra.");
    }
    const body=req.body||{};
    const sede=body.sede;
    comprobarAcceso(req,sede);
    const rol=req.usuarioCaja?.rol;
    if(!["ADMINISTRADOR","SUPERVISOR"].includes(rol)){
      throw fallo(403,"No tiene permiso para registrar compras.");
    }
    if(typeof body.claveOperacion!=="string"||
      !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(body.claveOperacion)){
      throw fallo(400,"Identificador de compra inválido.");
    }

    const fechaTexto=diaComercial(body.fecha);
    const fecha=new Date(`${fechaTexto}T00:00:00.000Z`);
    const partesHoy=new Intl.DateTimeFormat("en-US",{
      timeZone:"America/Caracas",
      year:"numeric",month:"2-digit",day:"2-digit"
    }).formatToParts(new Date());
    const parte=tipo=>partesHoy.find(elemento=>elemento.type===tipo).value;
    const hoy=`${parte("year")}-${parte("month")}-${parte("day")}`;

    if(fechaTexto>hoy){
      throw fallo(400,"La fecha de compra no puede ser posterior a hoy.");
    }
    if(!["D","P","Bs"].includes(body.moneda)){
      throw fallo(400,"Moneda de compra inválida.");
    }
    const tasaCambio=body.moneda==="D"
      ?1:numeroPositivo(body.tasaCambio,"La tasa de cambio");

    if(typeof body.descripcion!=="string"||!body.descripcion.trim()){
      throw fallo(400,"Seleccione la descripción del gasto.");
    }
    if(typeof body.cajaChica!=="boolean"){
      throw fallo(400,"Debe indicar si la compra salió de caja chica.");
    }
    if(!Array.isArray(body.detalles)||!body.detalles.length||
      body.detalles.length>200){
      throw fallo(400,"La compra debe contener entre 1 y 200 productos.");
    }

    const ids=new Set();
    const detallesSolicitados=body.detalles.map(detalle=>{
      if(!detalle||typeof detalle.productoId!=="string"||
        !/^[a-f\d]{24}$/i.test(detalle.productoId)){
        throw fallo(400,"Hay un producto inválido en la compra.");
      }
      const productoId=detalle.productoId.toLowerCase();
      if(ids.has(productoId)){
        throw fallo(400,"El mismo producto no puede aparecer dos veces en la compra.");
      }
      ids.add(productoId);
      const cantidad=numeroPositivo(detalle.cantidad,"La cantidad");
      const costo=numeroPositivo(detalle.costoUnitarioMoneda,"El costo unitario");
      if(redondear(cantidad,3)!==cantidad){
        throw fallo(400,"La cantidad admite hasta tres decimales.");
      }
      if(redondear(costo,6)!==costo){
        throw fallo(400,"El costo admite hasta seis decimales.");
      }
      return {productoId,cantidad,costoUnitarioMoneda:costo};
    });

    const numeroRecibo=body.numeroRecibo==null||
      String(body.numeroRecibo).trim()==="0"
      ?"":String(body.numeroRecibo).trim();

    const cargosSolicitados=normalizarCargos(body.cargos);
    const calculoCompra=calcularImportesCompra(detallesSolicitados,cargosSolicitados);
    const solicitud={
      fecha,sede,
      descripcion:body.descripcion.trim(),
      moneda:body.moneda,
      numeroRecibo,
      cajaChica:body.cajaChica,
      tasaCambio,
      detalles:detallesSolicitados,
      cargos:cargosSolicitados
    };

    // IMPEDIR DUPLICACIÓN DE COMPRAS
    const hash=createHash("sha256")
      .update(`compra:${req.usuarioCaja._id}:${sede}:${body.claveOperacion}`)
      .digest("hex");
    const gastoId=new mongoose.Types.ObjectId(hash.slice(0,24));
    const existente=await Gastos.findById(gastoId).session(session).lean();
    if(existente){
      if(!existente.compraReventa){
        throw fallo(409,"El identificador ya pertenece a otro registro.");
      }
      const firmaExistente=firmaCompra({
        ...existente,
        tasaCambio:existente.compraReventa.tasaCambio,
        detalles:existente.compraReventa.detalles,
        cargos:existente.compraReventa.cargos||[]
      });
      if(firmaExistente!==firmaCompra(solicitud)){
        throw fallo(409,"Esta operación ya se guardó con otros datos. Consulte la compra.");
      }
      return res.json({ok:true,repetida:true,gasto:existente});
    }

    // PROTEGER PERÍODOS CERRADOS
    const inicioMes=new Date(fecha);
    inicioMes.setUTCDate(1);
    const finMes=new Date(inicioMes);
    finMes.setUTCMonth(finMes.getUTCMonth()+1);
    const filtroMesCerrado={
      fecha:{$gte:inicioMes,$lt:finMes},
      cierre:"S",
      ...porSede(sede)
    };
    const gastoCerrado=await Gastos.exists(filtroMesCerrado).session(session);
    const entradaCerrada=await Entrada.exists(filtroMesCerrado).session(session);
    if(gastoCerrado||entradaCerrada){
      throw fallo(409,"No puede registrar compras en un mes cerrado.");
    }

    if(numeroRecibo){
      const reciboExistente=await Gastos.exists({
        numeroRecibo,
        cierre:{$ne:"S"},
        ...porSede(sede)
      }).session(session);
      if(reciboExistente){
        throw fallo(409,"Ya existe un gasto abierto con ese recibo.");
      }
    }

    const detalles=[],entradasNuevas=[];
    let totalUSD=0,totalCostoUSD=0;
    const planes=[];

    // COMPROBAR PRODUCTOS ANTES DE GUARDAR
    for(const linea of calculoCompra.detalles){
      const producto=await Producto.findOne({
        _id:linea.productoId,
        ...porSede(sede)
      }).session(session);
      if(!producto){
        throw fallo(404,"Uno de los productos no pertenece a esta sede.");
      }
      if(producto.origen!=="COMPRADO"){
        throw fallo(400,`${producto.descripcion}: solo se admiten productos comprados para reventa.`);
      }
      const movimientos=await comprobarFechaCompra(
        producto,fecha,sede,session,rol
      );
      const saldoCompra=await saldoInventario(producto,sede,session);
      if(saldoCompra.stockReal===null||!Number.isFinite(saldoCompra.stockReal)){
        throw fallo(409,`${producto.descripcion}: no se pudo verificar el saldo real. Revise las facturas antes de registrar la compra.`);
      }
      planes.push({
        linea,
        producto,
        movimientos,
        existencias:redondear(saldoCompra.stockReal,3),
        costoAnterior:Number(producto.costo)
      });
    }

    const confirmacion=resolverOrdenVentas(req,solicitud,planes);
    if(confirmacion.advertencia){
      return res.status(409).json(confirmacion.advertencia);
    }

    // RECONSTRUIR EXISTENCIAS ANTERIORES A LA COMPRA
    for(const plan of planes){
      const {producto,movimientos}=plan;
      const ventasMismoDia=movimientos.mismoDia.map(v=>({
        ...v,
        orden:confirmacion.posteriores.has(v.clave)?"POSTERIOR":"ANTERIOR"
      }));
      const ventasPosteriores=[
        ...movimientos.posteriores,
        ...ventasMismoDia.filter(v=>v.orden==="POSTERIOR")
      ];
      const vendidosPosteriores=redondear(
        ventasPosteriores.reduce((s,v)=>s+v.cantidad,0),3
      );
      if(!Number.isFinite(vendidosPosteriores)){
        throw fallo(409,`${producto.descripcion}: no se pudo comprobar la cantidad vendida después de la compra.`);
      }
      if(vendidosPosteriores>0&&movimientos.otrosMovimientosMismoDia){
        throw fallo(409,`${producto.descripcion}: hay otras entradas o salidas del día de compra. Revise si la mercancía ya fue ingresada y el orden de los movimientos antes de regularizar el costo.`);
      }
      plan.vendidosPosteriores=vendidosPosteriores;
      plan.ventasMismoDia=ventasMismoDia;
      plan.ventasPosteriores=ventasPosteriores;
    }

    // CALCULAR COSTOS ANTES DE GUARDAR
    for(const plan of planes){
      const {linea,existencias,costoAnterior,vendidosPosteriores}=plan;
      const subtotalMoneda=linea.subtotalMoneda;
      const costoTotalMoneda=linea.costoTotalMoneda;
      const subtotalUSD=redondear(subtotalMoneda/tasaCambio);
      const costoTotalUSD=redondear(costoTotalMoneda/tasaCambio);
      const costoUnitarioUSD=redondear(costoTotalUSD/linea.cantidad);
      if(!Number.isFinite(subtotalUSD)||subtotalUSD<=0||
        !Number.isFinite(costoTotalUSD)||costoTotalUSD<=0||
        !Number.isFinite(costoUnitarioUSD)||costoUnitarioUSD<=0){
        throw fallo(400,"El equivalente en dólares es inválido o demasiado pequeño. Revise los importes y la tasa.");
      }
      const costoPromedio=calcularPromedioCompra(
        existencias,vendidosPosteriores,linea.cantidad,costoAnterior,costoTotalUSD
      );
      Object.assign(plan,{
        subtotalMoneda,costoTotalMoneda,subtotalUSD,
        costoTotalUSD,costoUnitarioUSD,costoPromedio
      });
    }

    // REGISTRAR REGULARIZACIONES Y ENTRADAS
    for(const plan of planes){
      const {
        linea,producto,existencias,costoAnterior,
        vendidosPosteriores,ventasMismoDia,ventasPosteriores,
        subtotalMoneda,costoTotalMoneda,subtotalUSD,
        costoTotalUSD,costoUnitarioUSD,costoPromedio
      }=plan;

      if(vendidosPosteriores>0||ventasMismoDia.length){
        await mongoose.connection.db.collection("regularizacionesCompras").insertOne({
          gastoId,
          productoId:producto._id,
          sede,
          fechaCompra:fecha,
          registradoEl:new Date(),
          registradoPor:req.usuarioCaja._id,
          cantidadCompra:linea.cantidad,
          cantidadVendidaPosterior:vendidosPosteriores,
          ventasMismoDia,
          ventasPosteriores,
          ...(ventasMismoDia.length?{
            confirmacionOrden:{
              revision:confirmacion.revision,
              motivo:confirmacion.motivo,
              autorizadoPor:req.usuarioCaja._id,
              rol
            }
          }:{}),
          existenciaAntesDeRegistrar:existencias,
          existenciaAnteriorALaCompra:redondear(existencias+vendidosPosteriores,3),
          costoAnterior,
          costoCompraUSD:costoTotalUSD,
          costoPromedioNuevo:costoPromedio,
          tratamientoVentas:"Se conservan los costos históricos registrados; no se recalculan utilidades pasadas."
        },{session});
      }

      const entradaId=new mongoose.Types.ObjectId();
      detalles.push({
        productoId:producto._id,
        codigo:producto.codigo,
        descripcion:producto.descripcion,
        actividadProductiva:producto.actividadProductiva||null,
        cantidad:linea.cantidad,
        costoUnitarioMoneda:linea.costoUnitarioMoneda,
        subtotalBaseMoneda:linea.subtotalBaseMoneda,
        cargosCostoMoneda:linea.cargosCostoMoneda,
        cargosNoCostoMoneda:linea.cargosNoCostoMoneda,
        subtotalMoneda,
        subtotalUSD,
        costoTotalMoneda,
        costoTotalUSD,
        costoUnitarioUSD,
        entradaId
      });

      entradasNuevas.push({
        _id:entradaId,
        fecha,
        sede,
        categoria:producto.categoria,
        productoId:producto._id,
        codigo:producto.codigo,
        cantidad:linea.cantidad,
        observacion:"COMPRAS",
        precioCompra:costoUnitarioUSD,
        precioVenta:producto.venta,
        gastoId,
        monedaCompra:body.moneda,
        costoUnitarioMoneda:linea.costoUnitarioMoneda,
        tasaCambioCompra:tasaCambio,
        cierre:"N"
      });

      // ACTUALIZAR ÚNICAMENTE EL COSTO PROMEDIO
      producto.costo=costoPromedio;
      await producto.save({session});
      totalUSD+=subtotalUSD;
      totalCostoUSD+=costoTotalUSD;
    }

    // REGISTRAR GASTO
    const [gasto]=await Gastos.create([{
      _id:gastoId,
      fecha,
      sede,
      descripcion:solicitud.descripcion,
      clasificacion:"COMPRA_REVENTA",
      actividadProductiva:null,
      moneda:body.moneda,
      monto:calculoCompra.totalMoneda,
      numeroRecibo:numeroRecibo||null,
      cajaChica:body.cajaChica,
      usuario:String(req.usuarioCaja._id),
      cierre:"N",
      compraReventa:{
        claveOperacion:body.claveOperacion,
        tasaCambio,
        subtotalProductosMoneda:calculoCompra.subtotalProductosMoneda,
        totalCargosMoneda:calculoCompra.totalCargosMoneda,
        cargosCostoMoneda:calculoCompra.cargosCostoMoneda,
        cargosNoCostoMoneda:calculoCompra.cargosNoCostoMoneda,
        totalUSD:redondear(totalUSD),
        totalCostoUSD:redondear(totalCostoUSD),
        cargos:calculoCompra.cargos,
        detalles
      }
    }],{session});

    await Entrada.insertMany(entradasNuevas,{session});
    return res.json({ok:true,repetida:false,gasto});
  }catch(error){
    return responderFallo(res,error);
  }
}