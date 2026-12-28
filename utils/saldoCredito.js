import Ventas from "../models/dbVentas.js";
import Vendidos from "../models/dbVendidos.js";
import Moneda from "../models/dbMoneda.js";
import Tasas from "../models/dbTasas.js";
import {fallo,diaComercial} from "./controlCaja.js";

export const TOLERANCIA_CREDITO=0.25;
export const sedeCredito=sede=>sede==="MONASTERIO"
  ?{sede}
  :{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};

const operaciones=["VENTA","ABONO DE CREDITO","VUELTOS"];

const importe=(mov,campo)=>{
  const n=Number(mov[campo]??0);
  if(!Number.isFinite(n))throw fallo(409,"Hay un importe inválido en los pagos.");
  return n;
};

// CALCULAR SALDO REAL DEL CRÉDITO
export async function saldoCredito(venta,session=null,movimientos=null){
  const sede=venta.sede||"TIENDITA";
  const lista=movimientos??await Moneda.find({
    factura:venta.factura,
    ...sedeCredito(sede),
    operacion:{$in:operaciones}
  }).sort({fecha:1,_id:1}).session(session).lean();
  const esCredito=venta.estado==="CREDITO"||
    venta.origenCredito===true||
    lista.some(m=>m.operacion==="ABONO DE CREDITO");
  const tasas=new Map();
  const abonos=[];
  let totalPagado=0;
  try{
    if(!Number.isFinite(venta.total)||venta.total<0){
      throw fallo(409,"Total de factura inválido.");
    }
    for(const m of lista){
      if(!operaciones.includes(m.operacion))continue;
      const usd=importe(m,"efectivoD")+
        importe(m,"zelle")+
        importe(m,"paypal");
      const cop=importe(m,"efectivoP")+importe(m,"transferenciaP");
      const bs=importe(m,"efectivoBs")+importe(m,"transferenciaBs")+
        importe(m,"puntoBs")+importe(m,"pagomovilBs");
      const usdt=importe(m,"binanceUSDT");
      const tasaUSDT=Number(m.tasaUSDT??1);
      if(usdt&&(!Number.isFinite(tasaUSDT)||tasaUSDT<=0)){
        throw fallo(409,"Tasa USDT inválida.");
      }
      let tasaP=null,tasaD=null;
      if(cop||bs){
        const dia=diaComercial(m.fecha);
        if(!tasas.has(dia)){
          const inicio=new Date(dia+"T00:00:00.000Z");
          const fin=new Date(inicio.getTime()+86400000);
          const registros=await Tasas.find({
            ...sedeCredito(sede),
            fecha:{$gte:inicio,$lt:fin}
          }).session(session).lean();
          if(!registros.length||
            registros.some(t=>t.tasaP!==registros[0].tasaP||
              t.tasaD!==registros[0].tasaD)){
            throw fallo(409,"Falta una tasa histórica única para "+dia+".");
          }
          tasas.set(dia,registros[0]);
        }
        const t=tasas.get(dia);
        tasaP=Number(t.tasaP);
        tasaD=Number(t.tasaD);
        if((cop&&!(tasaP>0))||(bs&&!(tasaD>0))){
          throw fallo(409,"Hay una tasa histórica inválida.");
        }
      }
      const cambio=m.operacion==="VUELTOS";
      const partes=[
        usd,
        cop?cop/tasaP:0,
        bs?bs/tasaD:0,
        usdt?usdt*tasaUSDT:0
      ];
      if(!cambio&&partes.some(n=>n<0)){
        throw fallo(409,"Hay un pago con importe negativo.");
      }
      const equivalente=partes.reduce(
        (s,n)=>s+(cambio?-Math.abs(n):n),0
      );
      totalPagado+=equivalente;
      if(!cambio){
        abonos.push({
          ...m,
          tasaP,
          tasaD,
          equivalenteDolares:equivalente
        });
      }
    }
    const diferencia=Number(venta.total)-totalPagado;
    const saldoUSD=Math.abs(diferencia)<=TOLERANCIA_CREDITO+1e-9
      ?0:diferencia;
    return {
      esCredito,
      verificable:true,
      totalPagado,
      saldoUSD,
      pagada:saldoUSD<=0,
      abonos
    };
  }catch(error){
    if(!error.estado)throw error;
    return {
      esCredito,
      verificable:false,
      saldoUSD:null,
      pagada:false,
      abonos,
      mensaje:error.message
    };
  }
}

// BUSCAR FACTURA POR NÚMERO Y SEDE
export async function buscarVentaCredito(
  factura,sede,session,{obligatoria=false}={}
){
  if(!Number.isSafeInteger(Number(factura))||Number(factura)<=0){
    if(obligatoria)throw fallo(400,"Factura inválida.");
    return null;
  }
  const ventas=await Ventas.find({
    factura:Number(factura),
    ...sedeCredito(sede),
    tipoMovimiento:{$ne:"OTRO_INGRESO"}
  }).session(session).lean();
  if(ventas.length!==1){
    if(obligatoria||ventas.length>1){
      throw fallo(409,"La factura no tiene una venta única en esta sede.");
    }
    return null;
  }
  return ventas[0];
}

// ACTUALIZAR ESTADO DEL CRÉDITO
export async function actualizarEstadoCredito(
  venta,session,{usuarioId=null}={}
){
  if(!venta)return null;
  const saldo=await saldoCredito(venta,session);
  if(!saldo.esCredito)return saldo;
  if(!session?.inTransaction()){
    throw fallo(500,"Falta la transacción del crédito.");
  }
  let estado=venta.estado;
  let revisionInventario=false;
  if(saldo.verificable){
    const objetivo=saldo.pagada?"CONTADO":"CREDITO";
    if(objetivo!==estado){
      // Evitar modificar indirectamente descuentos históricos.
      revisionInventario=!!await Vendidos.exists({
        factura:venta.factura,
        ...sedeCredito(venta.sede||"TIENDITA"),
        descuentaInventario:{$ne:false}
      }).session(session);
      if(!revisionInventario)estado=objetivo;
    }
  }
  const antes=venta.estado;
  const r=await Ventas.collection.updateOne(
    {_id:venta._id},
    {
      $set:{
        estado,
        origenCredito:true,
        revisionCreditoInventario:revisionInventario,
        updatedAt:new Date()
      },
      $inc:{__v:1}
    },
    {session}
  );
  if(r.matchedCount!==1){
    throw fallo(409,"La factura cambió durante el abono.");
  }
  if(antes!==estado){
    await Ventas.db.collection("auditoriaCreditos").insertOne({
      ventaId:venta._id,
      factura:venta.factura,
      sede:venta.sede||"TIENDITA",
      antes,
      estado,
      saldoUSD:saldo.saldoUSD,
      fecha:new Date(),
      usuarioId
    },{session});
  }
  return {...saldo,estado,revisionInventario};
}