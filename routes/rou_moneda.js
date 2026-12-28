import express from "express";
import Moneda,{normalizarPagoPaypal} from "../models/dbMoneda.js";
import {
  buscarVentaCredito,
  saldoCredito,
  actualizarEstadoCredito,
  TOLERANCIA_CREDITO
} from "../utils/saldoCredito.js";
import {fallo,responderFallo} from "../utils/controlCaja.js";
import {protegerMoneda} from "../middleware/bloqueoVentas.js";

const router=express.Router();
router.use(protegerMoneda);

// VALIDAR PAGOS EN BINANCE
async function validarBinance(datos,session,excluirId=null){
  const monto=Number(datos.binanceUSDT??0);
  const referencia=String(datos.referenciaBinance??"").trim();
  const tasa=Number(datos.tasaUSDT??1);
  if(!Number.isFinite(monto)||monto<0){
    throw fallo(400,"Importe de Binance inválido.");
  }
  if(monto===0)return;
  if(datos.operacion==="VUELTOS"){
    throw fallo(400,"No se permiten vueltos en USDT.");
  }
  if(!referencia){
    throw fallo(400,"Debe ingresar la referencia de Binance.");
  }
  if(tasa!==1){
    throw fallo(400,"La tasa de USDT debe ser 1.");
  }
  const filtro={
    referenciaBinance:referencia,
    binanceUSDT:{$gt:0}
  };
  if(excluirId)filtro._id={$ne:excluirId};
  const duplicado=await Moneda.exists(filtro).session(session);
  if(duplicado){
    throw fallo(409,"Esta referencia de Binance ya está registrada.");
  }
}

// REGISTRAR MOVIMIENTO
router.post("/",async(req,res)=>{
  try{
    const nuevo=new Moneda(req.body);
    const session=req.cajaMongo;
    const esAbono=nuevo.operacion==="ABONO DE CREDITO";
    const venta=(esAbono||nuevo.operacion==="VUELTOS")
      ?await buscarVentaCredito(
        nuevo.factura,
        nuevo.sede||"TIENDITA",
        session,
        {obligatoria:esAbono}
      ):null;

    let previo=null;
    if(esAbono){
      previo=await saldoCredito(venta,session);
      if(!previo.esCredito){
        throw fallo(409,"La factura no corresponde a un crédito.");
      }
      if(!previo.verificable){
        throw fallo(409,previo.mensaje||"No se pudo verificar el saldo del crédito.");
      }
      if(previo.pagada){
        throw fallo(409,"La factura ya fue pagada. Actualice la consulta.");
      }
    }

    nuevo.set(normalizarPagoPaypal(nuevo));
    await validarBinance(nuevo,session);
    await nuevo.save({session});

    // ACTUALIZAR ESTADO DEL CRÉDITO AUTOMÁTICAMENTE
    const credito=await actualizarEstadoCredito(venta,session,{
      usuarioId:req.usuarioCaja?._id
    });

    if(esAbono){
      if(!credito?.verificable){
        throw fallo(409,credito?.mensaje||"No se pudo verificar el abono.");
      }
      if(!(credito.totalPagado>previo.totalPagado)){
        throw fallo(400,"El abono debe ser mayor que cero.");
      }
      if(credito.saldoUSD < -TOLERANCIA_CREDITO){
        throw fallo(409,"El abono excede el saldo de la factura.");
      }
    }

    return res.json({
      ok:true,
      mensaje:"Movimiento registrado correctamente",
      credito,
      moneda:nuevo
    });
  }catch(error){
    if(error.estado)return responderFallo(res,error);
    let mensaje="Error en el servidor";
    if(error?.errors?.fecha?.kind==="required"){
      mensaje="Falta ingresar la fecha del pago";
    }
    return res.status(500).json({
      ok:false,
      mensaje,
      detalle:error.message
    });
  }
});

// OBTENER TODOS LOS MOVIMIENTOS
router.get("/",async(req,res)=>{
  try{
    const lista=await Moneda.find()
      .session(req.cajaMongo)
      .sort({createdAt:-1});
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error obteniendo movimientos"
    });
  }
});

// BUSCAR POR RANGO
router.get("/rango",async(req,res)=>{
  try{
    const {desde,hasta}=req.query;
    const inicio=new Date(desde);
    const fin=new Date(hasta);
    fin.setDate(fin.getDate()+1);
    const lista=await Moneda.find({
      fecha:{$gte:inicio,$lt:fin}
    }).session(req.cajaMongo);
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando movimientos por rango"
    });
  }
});

// BUSCAR POR FACTURA Y SEDE
router.get("/factura/:numero",async(req,res)=>{
  try{
    const {numero}=req.params;
    const sede=req.query.sede||"TIENDITA";
    if(!["TIENDITA","MONASTERIO"].includes(sede)){
      return res.status(400).json({
        ok:false,
        mensaje:"Sede inválida"
      });
    }
    const filtroSede=sede==="MONASTERIO"
      ?{sede:"MONASTERIO"}
      :{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
    const lista=await Moneda.find({
      factura:numero,
      ...filtroSede
    }).session(req.cajaMongo).sort({fecha:1,createdAt:1});
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando movimientos por factura"
    });
  }
});

// BUSCAR POR FECHA
router.get("/fecha/:dia",async(req,res)=>{
  try{
    const sede=req.query.sede||"TIENDITA";
    const dia=new Date(req.params.dia);
    const siguiente=new Date(dia);
    siguiente.setDate(siguiente.getDate()+1);
    const lista=await Moneda.find({
      sede,
      fecha:{$gte:dia,$lt:siguiente}
    }).session(req.cajaMongo);
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando movimientos por fecha"
    });
  }
});

// BUSCAR POR OPERACIÓN
router.get("/operacion/:tipo",async(req,res)=>{
  try{
    const tipo=req.params.tipo.toUpperCase();
    const lista=await Moneda.find({
      operacion:tipo
    }).session(req.cajaMongo);
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando movimientos por operación"
    });
  }
});

// BUSCAR POR REFERENCIA
router.get("/referencia/:ref",async(req,res)=>{
  try{
    const ref=req.params.ref;
    const lista=await Moneda.find({
      $or:[
        {"referencia-P":ref},
        {"referencia-TBs":ref},
        {"referencia-PMBs":ref},
        {"referencia-Z":ref},
        {referenciaPaypal:ref},
        {referenciaBinance:ref}
      ]
    }).session(req.cajaMongo);
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando por referencia"
    });
  }
});

// BUSCAR POR BANCO
router.get("/banco/:nombre",async(req,res)=>{
  try{
    const banco=req.params.nombre.toUpperCase();
    const lista=await Moneda.find({
      $or:[
        {"banco-P":banco},
        {"banco-TBs":banco},
        {"banco-PMBs":banco},
        {"banco-Z":banco},
          ...(banco==="PAYPAL"?[{paypal:{$gt:0}}]:[])
      ]
    }).session(req.cajaMongo);
    return res.json({ok:true,lista});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error buscando por banco"
    });
  }
});

// OBTENER MOVIMIENTO POR ID
router.get("/:id",async(req,res)=>{
  try{
    const movimiento=await Moneda.findById(req.params.id)
      .session(req.cajaMongo);
    if(!movimiento){
      return res.json({
        ok:false,
        mensaje:"Movimiento no encontrado"
      });
    }
    return res.json({ok:true,mov:movimiento});
  }catch{
    return res.status(500).json({
      ok:false,
      mensaje:"Error obteniendo movimiento"
    });
  }
});

// ACTUALIZAR MOVIMIENTO
router.put("/:id",async(req,res)=>{
  try{
    const session=req.cajaMongo;
    const original=await Moneda.findById(req.params.id).session(session);
    if(!original){
      throw fallo(404,"Movimiento no encontrado.");
    }

    if(original.operacion==="ABONO DE CREDITO"&&
      req.body.operacion!==undefined&&
      req.body.operacion!==original.operacion){
      throw fallo(409,"No puede cambiar el tipo de un abono de crédito.");
    }

    const venta=["VENTA","ABONO DE CREDITO","VUELTOS"].includes(original.operacion)
      ?await buscarVentaCredito(
        original.factura,
        original.sede||"TIENDITA",
        session,
        {obligatoria:original.operacion==="ABONO DE CREDITO"}
      ):null;

    const eraCredito=venta?await saldoCredito(venta,session):null;
    if(eraCredito?.esCredito&&(
      (req.body.factura!==undefined&&Number(req.body.factura)!==original.factura)||
      (req.body.sede!==undefined&&req.body.sede!==(original.sede||"TIENDITA"))||
      (req.body.operacion!==undefined&&req.body.operacion!==original.operacion)
    )){
      throw fallo(409,"No puede cambiar la factura, sede ni tipo de un movimiento de crédito.");
    }
    if(req.body.operacion==="ABONO DE CREDITO"&&
      original.operacion!=="ABONO DE CREDITO"){
      throw fallo(409,"Registre el abono desde la factura.");
    }

    await validarBinance(
      {...original.toObject(),...req.body},
      session,
      original._id
    );

    const paypalNormalizado=normalizarPagoPaypal({
      ...original.toObject(),
      ...req.body
    });

    const actualizado=await Moneda.findByIdAndUpdate(
      req.params.id,
      {...req.body,...paypalNormalizado},
      {new:true,runValidators:true}
    ).session(session);

    if(!actualizado){
      return res.status(404).json({
        ok:false,
        mensaje:"Documento no encontrado"
      });
    }

    const credito=await actualizarEstadoCredito(venta,session,{
      usuarioId:req.usuarioCaja?._id
    });

    if(eraCredito?.esCredito&&!credito?.verificable){
      throw fallo(409,credito?.mensaje||"No se pudo verificar el saldo actualizado.");
    }
    if(eraCredito?.esCredito&&credito?.saldoUSD < -TOLERANCIA_CREDITO&&
      (!eraCredito.verificable||credito.saldoUSD<eraCredito.saldoUSD-1e-9)){
      throw fallo(409,"El cambio excede el saldo de la factura.");
    }
    if(credito?.revisionInventario&&venta.estado==="CONTADO"&&!credito.pagada){
      throw fallo(409,"El cambio reabriría una factura con inventario descontado. Requiere conciliación administrativa.");
    }

    return res.json({
      ok:true,
      moneda:actualizado,
      credito
    });
  }catch(error){
    if(error.estado)return responderFallo(res,error);
    return res.status(500).json({
      ok:false,
      mensaje:error.message
    });
  }
});

// ELIMINAR MOVIMIENTO
router.delete("/:id",async(req,res)=>{
  try{
    const session=req.cajaMongo;
    if(!session?.inTransaction()){
      throw fallo(500,"Falta la protección transaccional.");
    }

    const movimiento=await Moneda.findById(req.params.id).session(session);
    if(!movimiento){
      throw fallo(404,"Movimiento no encontrado.");
    }

    // PROTEGER ELIMINACIÓN DE ABONOS
    if(movimiento.operacion==="ABONO DE CREDITO"){
      if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
        throw fallo(403,"Solo el administrador puede eliminar abonos.");
      }
      const sedeMovimiento=movimiento.sede||"TIENDITA";
      const facturaSolicitada=Number(req.query.factura);
      if(!Number.isSafeInteger(facturaSolicitada)||
        facturaSolicitada!==movimiento.factura||
        req.query.sede!==sedeMovimiento){
        throw fallo(409,"El abono no corresponde a la factura y sede consultadas.");
      }

      // COMPROBAR SI HAY VUELTOS RELACIONADOS
      const inicio=new Date(movimiento.fecha);
      inicio.setUTCHours(0,0,0,0);
      const fin=new Date(inicio);
      fin.setUTCDate(fin.getUTCDate()+1);

      const filtroSede=sedeMovimiento==="MONASTERIO"
        ?{sede:"MONASTERIO"}
        :{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};

      const vuelto=await Moneda.exists({
        factura:movimiento.factura,
        operacion:"VUELTOS",
        fecha:{$gte:inicio,$lt:fin},
        ...filtroSede
      }).session(session);

      if(vuelto){
        throw fallo(409,"Esta factura tiene un vuelto registrado el mismo día. Debe revisarse junto con el abono antes de eliminarlo.");
      }
    }

    const venta=["VENTA","ABONO DE CREDITO","VUELTOS"].includes(movimiento.operacion)
      ?await buscarVentaCredito(
        movimiento.factura,
        movimiento.sede||"TIENDITA",
        session,
        {obligatoria:movimiento.operacion==="ABONO DE CREDITO"}
      ):null;

    // CONSERVAR EL ORIGEN DEL CRÉDITO
    if(venta&&movimiento.operacion==="ABONO DE CREDITO"){
      venta.origenCredito=true;
    }

    const eliminado=await Moneda.findOneAndDelete({
      _id:movimiento._id,
      operacion:movimiento.operacion,
      factura:movimiento.factura
    }).session(session);

    if(!eliminado){
      throw fallo(409,"El movimiento cambió. Actualice la consulta.");
    }

    // RECALCULAR SALDO Y ESTADO
    const credito=await actualizarEstadoCredito(venta,session,{
      usuarioId:req.usuarioCaja?._id
    });
    if(credito?.esCredito&&venta.estado==="CONTADO"&&!credito.verificable){
      throw fallo(409,credito.mensaje||"No se pudo verificar el saldo después de eliminar el pago.");
    }
    if(credito?.revisionInventario&&venta.estado==="CONTADO"&&!credito.pagada){
      throw fallo(409,"La eliminación reabriría una factura con inventario descontado. Requiere conciliación administrativa.");
    }

    return res.json({
      ok:true,
      mensaje:"Movimiento eliminado correctamente",
      credito,
      eliminado
    });
  }catch(error){
    return responderFallo(res,error);
  }
});

export default router;