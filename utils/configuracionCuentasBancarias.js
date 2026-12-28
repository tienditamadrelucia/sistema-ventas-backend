import mongoose from "mongoose";
import CuentaBancaria from "../models/CuentaBancaria.js";
import {comprobarAcceso,exigirAdministrador} from "./controlCaja.js";
import {confirmarTransaccion,traducirErrorTransaccion} from "./transaccionCaja.js";

// CONFIGURACIÓN INICIAL
const T="TIENDITA",M="MONASTERIO",C="COMPARTIDA";
export const CUENTAS_BANCARIAS_INICIALES=[
  {
    codigo:"BNC_TIENDITA",
    nombre:"BNC - Tiendita",
    banco:"Nacional de Crédito",
    moneda:"BS",
    sedeTitular:T,
    sedesOperacion:[T],
    metodos:["PAGO_MOVIL"]
  },
  {
    codigo:"BNC_MONASTERIO_PUNTO",
    nombre:"BNC - Monasterio (Punto Tiendita)",
    banco:"Nacional de Crédito",
    moneda:"BS",
    sedeTitular:M,
    sedesOperacion:[T],
    metodos:["PUNTO"]
  },
  {
    codigo:"BDV_TIENDITA",
    nombre:"Banco de Venezuela - Tiendita (Ahorro)",
    banco:"Venezuela",
    moneda:"BS",
    sedeTitular:T,
    sedesOperacion:[T],
    metodos:["TRANSFERENCIA"]
  },
  {
    codigo:"BDV_MONASTERIO",
    nombre:"Banco de Venezuela - Monasterio (Corriente)",
    banco:"Venezuela",
    moneda:"BS",
    sedeTitular:M,
    sedesOperacion:[M],
    metodos:["TRANSFERENCIA","PUNTO"]
  },
  {
    codigo:"BDT_MONASTERIO",
    nombre:"BDT - Monasterio",
    banco:"BDT",
    moneda:"BS",
    sedeTitular:M,
    sedesOperacion:[M],
    metodos:["TRANSFERENCIA","PAGO_MOVIL"]
  },
  {
    codigo:"BANCOLOMBIA_TIENDITA",
    nombre:"Bancolombia - Glenda",
    banco:"Bancolombia",
    titular:"Glenda",
    moneda:"COP",
    sedeTitular:T,
    sedesOperacion:[T],
    metodos:["TRANSFERENCIA"]
  },
  {
    codigo:"BANCOLOMBIA_MONASTERIO",
    nombre:"Bancolombia - Maribel",
    banco:"Bancolombia",
    titular:"Maribel",
    moneda:"COP",
    sedeTitular:M,
    sedesOperacion:[M],
    metodos:["TRANSFERENCIA"]
  },
  {
    codigo:"ZELLE_COMPARTIDA",
    nombre:"Zelle",
    banco:"Zelle",
    moneda:"USD",
    sedeTitular:C,
    sedesOperacion:[T,M],
    metodos:["ZELLE"]
  },
  {
    codigo:"PAYPAL_MONASTERIO",
    nombre:"PayPal - Monasterio",
    banco:"PayPal",
    moneda:"USD",
    sedeTitular:M,
    sedesOperacion:[M],
    metodos:["PAYPAL"]
  },
  {
    codigo:"BINANCE_COMPARTIDA",
    nombre:"Binance",
    banco:"Binance",
    moneda:"USDT",
    sedeTitular:C,
    sedesOperacion:[T,M],
    metodos:["BINANCE"]
  }
];

// INICIALIZAR CUENTAS SIN DUPLICAR NI SOBRESCRIBIR
export async function inicializarCuentasBancarias(req){
  exigirAdministrador(req);
  comprobarAcceso(req,T);
  comprobarAcceso(req,M);
  await CuentaBancaria.createIndexes();
  const session=await mongoose.startSession();
  try{
    session.startTransaction({
      readConcern:{level:"snapshot"},
      writeConcern:{w:"majority"}
    });
    const creadas=[],existentes=[];
    for(const datos of CUENTAS_BANCARIAS_INICIALES){
      const cuenta=new CuentaBancaria({
        ...datos,
        creadoPor:req.usuarioCaja._id
      });
      await cuenta.validate();
      const ahora=new Date();
      const registro={
        ...cuenta.toObject(),
        activa:true,
        createdAt:ahora,
        updatedAt:ahora,
        __v:0
      };
      // NO MODIFICAR CUENTAS EXISTENTES
      const resultado=await CuentaBancaria.collection.updateOne(
        {codigo:datos.codigo},
        {$setOnInsert:registro},
        {upsert:true,session}
      );
      if(resultado.upsertedCount===1){
        creadas.push(datos.codigo);
      }else{
        existentes.push(datos.codigo);
      }
    }
    await confirmarTransaccion(session);
    return {
      creadas,
      existentes,
      total:CUENTAS_BANCARIAS_INICIALES.length
    };
  }catch(error){
    if(session.inTransaction()){
      await session.abortTransaction().catch(()=>{});
    }
    throw traducirErrorTransaccion(error);
  }finally{
    await session.endSession();
  }
}