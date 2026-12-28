import Ventas from "../models/dbVentas.js";
import Moneda from "../models/dbMoneda.js";
import Vendidos from "../models/dbVendidos.js";
import FacturaReserva from "../models/FacturaReserva.js";
import ConciliacionBancaria from "../models/ConciliacionBancaria.js";
import PagoParticipacion from "../models/dbPagoParticipacion.js";
import Gastos from "../models/dbGastos.js";
import Ingresos from "../models/dbIngresos.js";
import {protegerEscrituras,fallo,validarSede,comprobarAcceso,exigirAdministrador,diaComercial} from "../utils/controlCaja.js";
import {ventaVinculada} from "../utils/facturacionPedidos.js";

const porSede=sede=>sede==="MONASTERIO"
  ?{sede}
  :{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};

function idValido(id){
  if(typeof id!=="string"||!/^[a-f\d]{24}$/i.test(id)){
    throw fallo(400,"ID inválido");
  }
  return id;
}

function cuerpo(req){
  const datos=req.body;
  if(!datos||typeof datos!=="object"||Array.isArray(datos)){
    throw fallo(400,"Datos inválidos");
  }
  if(Object.keys(datos).some(key=>
    key.startsWith("$")||key.includes(".")||["_id","__v"].includes(key)
  )){
    throw fallo(400,"Campos de actualización no permitidos");
  }
  return datos;
}

// =========================================================
// PROTEGER CONCILIACIONES BANCARIAS VIGENTES
// =========================================================
function comprobarTransaccion(session){
  if(!session?.inTransaction()){
    throw fallo(500,"Falta la protección transaccional.");
  }
}

export async function comprobarPagoNoConciliado(pago,session){
  comprobarTransaccion(session);
  const c=await ConciliacionBancaria.exists({
    estado:"VIGENTE",
    "pagos.monedaId":pago._id
  }).session(session);
  if(c){
    throw fallo(409,"Este pago está conciliado. La administradora debe revertir primero su conciliación bancaria.");
  }
}

export async function comprobarFacturaNoConciliada(factura,sede,session,pagos=null){
  comprobarTransaccion(session);
  validarSede(sede);
  // OTROS INGRESOS SIN FACTURA
  if(factura==null)return;
  if(!Number.isSafeInteger(factura)){
    throw fallo(400,"Factura inválida.");
  }
  const lista=pagos??await Moneda.find({factura,...porSede(sede)})
    .select("_id").session(session).lean();
  const filtros=[{pagos:{$elemMatch:{factura,sede}}}];
  if(lista.length){
    filtros.push({"pagos.monedaId":{$in:lista.map(p=>p._id)}});
  }
  const c=await ConciliacionBancaria.exists({
    estado:"VIGENTE",
    $or:filtros
  }).session(session);
  if(c){
    throw fallo(409,"La factura tiene pagos conciliados. La administradora debe revertir las conciliaciones antes de modificarla o eliminarla.");
  }
}

// =========================================================
// PROTEGER VENTAS
// =========================================================
export const protegerVentas=protegerEscrituras(async req=>{
  const ruta=req.path.replace(/\/$/,"")||"/";

  // REGULARIZAR CRÉDITOS PAGADOS
  if(req.method==="POST"&&ruta==="/regularizar-creditos"){
    if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
      throw fallo(403,"Solo la administradora puede regularizar créditos.");
    }
    const datos=cuerpo(req);
    return [{
      fecha:new Date().toLocaleDateString("sv-SE",{timeZone:"America/Caracas"}),
      sede:validarSede(datos.sede)
    }];
  }

  // GUARDADO COMPLETO DE VENTA
  if(req.method==="POST"&&ruta==="/operacion-completa"){
    const datos=cuerpo(req),nueva=datos.venta;
    if(!nueva||typeof nueva!=="object"||Array.isArray(nueva)){
      throw fallo(400,"Datos de venta inválidos");
    }
    const sedeNueva=validarSede(nueva.sede||"TIENDITA");
    comprobarAcceso(req,sedeNueva);
    const alcances=[{fecha:nueva.fecha,sede:sedeNueva}];

    if(datos.ventaId){
      const original=await Ventas.findById(
        idValido(datos.ventaId)
      ).session(req.cajaMongo);
      if(!original)throw fallo(404,"Venta no encontrada");
      comprobarAcceso(req,original.sede||"TIENDITA");

      // PROTEGER FACTURAS VINCULADAS A PEDIDOS
      if(await ventaVinculada(original._id,req.cajaMongo)){
        throw fallo(409,"Esta factura pertenece a un pedido. Requiere revisión administrativa.");
      }
      alcances.push(original);
      const pagos=await Moneda.find({
        factura:original.factura,
        ...porSede(original.sede||"TIENDITA")
      }).session(req.cajaMongo);

      // PROTEGER FACTURAS CON PAGOS CONCILIADOS
      await comprobarFacturaNoConciliada(
        original.factura,
        original.sede||"TIENDITA",
        req.cajaMongo,
        pagos
      );
      alcances.push(...pagos);
    }
    return alcances;
  }

  // CONSERVAR OTROS INGRESOS
  if(req.method==="POST"&&["/","/guardar"].includes(ruta)){
    const datos=cuerpo(req);
    if(ruta==="/guardar"||(datos.tipoMovimiento||"VENTA")==="VENTA"){
      throw fallo(410,"Use el guardado completo de venta, productos y pago");
    }
    return [{
      fecha:datos.fecha,
      sede:datos.sede||"TIENDITA"
    }];
  }

  // CAMBIAR ESTADO DE UNA VENTA
  const cambio=/^\/cambiar-estado\/([^/]+)$/.exec(ruta);
  if(req.method==="PUT"&&cambio){
    const venta=await Ventas.findById(
      idValido(cambio[1])
    ).session(req.cajaMongo);
    if(!venta)throw fallo(404,"Venta no encontrada");
    const datos=cuerpo(req);
    if(!["CONTADO","CREDITO"].includes(datos.estado)){
      throw fallo(400,"Estado inválido");
    }
    req.body={estado:datos.estado};
    return [venta];
  }

  throw fallo(403,"Esta operación requiere una comprobación de caja específica");
});

// =========================================================
// PROTEGER PAGOS Y VUELTOS
// =========================================================
export const protegerMoneda=protegerEscrituras(async req=>{
  const ruta=req.path.replace(/\/$/,"")||"/";

  if(req.method==="POST"&&ruta==="/"){
    const datos=cuerpo(req);
    const sede=validarSede(datos.sede||"TIENDITA");
    comprobarAcceso(req,sede);

    // PERMITIR NUEVOS ABONOS DE CRÉDITO
    // NO REEMPLAZAR UNA VENTA CONCILIADA
    if(datos.operacion==="VENTA"){
      await comprobarFacturaNoConciliada(
        Number(datos.factura),
        sede,
        req.cajaMongo
      );
    }
    return [{fecha:datos.fecha,sede}];
  }

  const coincidencia=/^\/([^/]+)$/.exec(ruta);
  if(coincidencia&&["PUT","DELETE"].includes(req.method)){
    const original=await Moneda.findById(
      idValido(coincidencia[1])
    ).session(req.cajaMongo);
    if(!original)throw fallo(404,"Movimiento no encontrado");

    const sedeOriginal=validarSede(original.sede||"TIENDITA");
    comprobarAcceso(req,sedeOriginal);

    // IMPEDIR MODIFICACIÓN O ELIMINACIÓN DE PAGO CONCILIADO
    await comprobarPagoNoConciliado(original,req.cajaMongo);

    if(req.method==="DELETE")return [original];

    const datos=cuerpo(req);
    const destino=validarSede(datos.sede??sedeOriginal);
    comprobarAcceso(req,destino);
    const facturaDestino=datos.factura===undefined?
      original.factura:Number(datos.factura);
    const operacionDestino=datos.operacion??original.operacion;
    if(destino!==sedeOriginal||facturaDestino!==original.factura||
      operacionDestino==="VENTA"&&original.operacion!=="VENTA"){
      await comprobarFacturaNoConciliada(
        facturaDestino,
        destino,
        req.cajaMongo
      );
    }
    return [
      original,
      {
        fecha:datos.fecha??original.fecha,
        sede:datos.sede??original.sede??"TIENDITA"
      }
    ];
  }
  throw fallo(403,"Operación de pagos no reconocida");
});

// =========================================================
// PROTEGER FACTURAS Y RESERVAS
// =========================================================
export const protegerFacturas=protegerEscrituras(async req=>{
  const ruta=req.path.replace(/\/$/,"");
  const completa=/^\/eliminar-completa\/([^/]+)$/.exec(ruta);
  const porReserva=/^\/(cancelar-sin-pago|cancelar-con-pago|eliminar)\/([^/]+)$/.exec(ruta);
  let factura,reserva,sede;

  if(req.method==="DELETE"&&completa){
    factura=Number(completa[1]);
    sede=validarSede(req.query.sede||"TIENDITA");

  }else if(req.method==="DELETE"&&porReserva){
    reserva=await FacturaReserva.findById(
      idValido(porReserva[2])
    ).session(req.cajaMongo);
    if(!reserva)throw fallo(404,"Reserva no encontrada");
    factura=Number(reserva.numero);
    sede=reserva.sede||"TIENDITA";

  }else if(req.method==="POST"&&ruta==="/marcar-pago"){
    factura=Number(cuerpo(req).numeroFactura);
    reserva=await FacturaReserva.findOne({
      numero:factura
    }).session(req.cajaMongo);
    if(!reserva)throw fallo(404,"Reserva no encontrada");
    sede=reserva.sede||"TIENDITA";
  }else{
    throw fallo(403,"Operación de factura no reconocida");
  }

  if(!Number.isSafeInteger(factura)||factura<=0){
    throw fallo(400,"Número de factura inválido");
  }
  comprobarAcceso(req,sede);

  // PROTEGER PAGOS DE LA OTRA SEDE, INCLUIDOS REGISTROS ANTIGUOS
  if(!completa){
    const ajeno=await Moneda.findOne({
      factura,
      ...porSede(sede==="TIENDITA"?"MONASTERIO":"TIENDITA")
    }).session(req.cajaMongo);
    if(ajeno){
      throw fallo(409,"Use la eliminación por factura y sede; la ruta antigua puede afectar otra sede");
    }
  }

  const filtro={factura,...porSede(sede)};
  const ventas=await Ventas.find(filtro).session(req.cajaMongo);

  // IMPEDIR ELIMINACIÓN DE FACTURAS VINCULADAS
  if(req.method==="DELETE"){
    for(const venta of ventas){
      if(await ventaVinculada(venta._id,req.cajaMongo)){
        throw fallo(409,"No puede eliminar una factura vinculada a una entrega de pedido.");
      }
    }
  }

  const pagos=await Moneda.find(filtro).session(req.cajaMongo);

  // IMPEDIR ELIMINACIÓN DE FACTURAS CON PAGOS CONCILIADOS
  if(req.method==="DELETE"){
    await comprobarFacturaNoConciliada(
      factura,sede,req.cajaMongo,pagos
    );
  }

  const alcances=[...ventas,...pagos].map(doc=>({
    fecha:doc.fecha,
    sede
  }));
  if(!alcances.length&&reserva?.fecha){
    alcances.push({fecha:reserva.fecha,sede});
  }
  return alcances;
});

// =========================================================
// PROTEGER CORRECCIONES DESDE CONTROL DE INTEGRIDAD
// =========================================================
export const protegerIntegridadBancaria=protegerEscrituras(async req=>{
  exigirAdministrador(req);
  const ruta=req.path.replace(/\/$/,"");
  const eliminar=/^\/eliminar\/(moneda|ventas|vendidos)\/([^/]+)$/.exec(ruta);
  const corregir=/^\/corregir-fecha\/(moneda|ventas)\/([^/]+)$/.exec(ruta);
  const coincidencia=req.method==="DELETE"?eliminar:
    req.method==="PUT"?corregir:null;
  if(!coincidencia){
    throw fallo(403,"Operación de integridad no reconocida.");
  }
  const tipo=coincidencia[1],id=idValido(coincidencia[2]);
  const datos=req.method==="PUT"?cuerpo(req):{};
  const sede=validarSede(req.method==="PUT"?
    datos.sede:req.query.sede||req.body?.sede||"TIENDITA");
  comprobarAcceso(req,sede);
  const Modelo=tipo==="moneda"?Moneda:tipo==="ventas"?Ventas:Vendidos;
  const original=await Modelo.findOne({
    _id:id,
    ...porSede(sede)
  }).session(req.cajaMongo);
  if(!original)throw fallo(404,"Registro no encontrado en esta sede.");

  const alcances=[{fecha:original.fecha??original.createdAt,sede}];
  if(tipo==="moneda"){
    await comprobarPagoNoConciliado(original,req.cajaMongo);
  }else{
    const pagos=original.factura==null?[]:await Moneda.find({
      factura:original.factura,
      ...porSede(sede)
    }).session(req.cajaMongo);
    await comprobarFacturaNoConciliada(
      original.factura,sede,req.cajaMongo,pagos
    );
    alcances.push(...pagos);
    if(tipo==="vendidos"){
      const cabeceras=await Ventas.find({
        factura:original.factura,
        ...porSede(sede)
      }).session(req.cajaMongo);
      alcances.push(...cabeceras);
    }
    if(tipo==="ventas"&&req.method==="DELETE"&&
      await ventaVinculada(original._id,req.cajaMongo)){
      throw fallo(409,"No puede eliminar una factura vinculada a una entrega de pedido.");
    }
  }

  if(req.method==="PUT"){
    if(typeof datos.fecha!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(datos.fecha)){
      throw fallo(400,"Fecha inválida.");
    }
    alcances.push({fecha:diaComercial(datos.fecha),sede});
  }
  return alcances;
});

// =========================================================
// PROTEGER ANULACIÓN DE LIQUIDACIÓN DE PARTICIPACIÓN
// =========================================================
export const protegerAnulacionParticipacion=protegerEscrituras(async req=>{
  exigirAdministrador(req);
  const pago=await PagoParticipacion.findById(
    idValido(req.params.id)
  ).session(req.cajaMongo);
  if(!pago)throw fallo(404,"Pago de participación no encontrado.");

  comprobarAcceso(req,pago.sedePaga);
  comprobarAcceso(req,pago.sedeRecibe);
  const alcances=[
    {fecha:pago.fecha,sede:pago.sedePaga},
    {fecha:pago.fecha,sede:pago.sedeRecibe}
  ];

  // COMPROBAR GASTO GENERADO
  const gasto=pago.gastoGenerado
    ?await Gastos.findById(pago.gastoGenerado).session(req.cajaMongo)
    :pago.numeroReciboGasto?await Gastos.findOne({
      sede:pago.sedePaga,
      numeroRecibo:pago.numeroReciboGasto,
      clasificacion:"TRANSFERENCIA_PARTICIPACION"
    }).session(req.cajaMongo):null;

  if(gasto){
    if((gasto.sede||"TIENDITA")!==pago.sedePaga){
      throw fallo(409,"El gasto vinculado corresponde a otra sede.");
    }
    alcances.push(gasto);
  }

  // COMPROBAR INGRESO DEL MONASTERIO
  if(pago.sedeRecibe==="MONASTERIO"){
    const ingreso=pago.ingresoGenerado
      ?await Ingresos.findById(pago.ingresoGenerado).session(req.cajaMongo)
      :pago.numeroReciboIngreso?await Ingresos.findOne({
        sede:"MONASTERIO",
        numeroReciboIngreso:pago.numeroReciboIngreso,
        origen:"PARTICIPACION"
      }).session(req.cajaMongo):null;
    if(ingreso){
      if(ingreso.sede!=="MONASTERIO"){
        throw fallo(409,"El ingreso vinculado corresponde a otra sede.");
      }
      alcances.push(ingreso);
    }

  // COMPROBAR FACTURA GENERADA EN TIENDITA
  }else if(pago.facturaIngresoTiendita){
    const filtro={
      sede:"TIENDITA",
      factura:pago.facturaIngresoTiendita
    };
    const pagos=await Moneda.find(filtro).session(req.cajaMongo);
    const ventas=await Ventas.find({
      ...filtro,
      origenIngreso:"PARTICIPACION"
    }).session(req.cajaMongo);
    await comprobarFacturaNoConciliada(
      pago.facturaIngresoTiendita,
      "TIENDITA",
      req.cajaMongo,
      pagos
    );
    alcances.push(...pagos,...ventas);
  }
  return alcances;
});