import mongoose from "mongoose";

// NORMALIZAR PAYPAL EN DÓLARES
export function normalizarPagoPaypal(datos){
  const valor=datos.paypal??0;
  const error=mensaje=>Object.assign(new Error(mensaje),{estado:400});

  if(!["number","string"].includes(typeof valor)||
    (typeof valor==="string"&&!valor.trim())){
    throw error("Importe de PayPal inválido.");
  }

  const paypal=Number(valor);
  const centavos=Math.round(paypal*100);

  if(!Number.isFinite(paypal)||paypal<0||!Number.isSafeInteger(centavos)||
    Math.abs(paypal*100-centavos)>0.000001){
    throw error("El importe de PayPal admite hasta dos decimales.");
  }

  if(!paypal)return {paypal:0,referenciaPaypal:""};

  if(datos.sede!=="MONASTERIO"){
    throw error("La cuenta PayPal está configurada para Monasterio.");
  }

  if(!["VENTA","ABONO DE CREDITO"].includes(datos.operacion)){
    throw error("PayPal solo admite pagos de ventas o abonos, no vueltos.");
  }

  if(typeof datos.referenciaPaypal!=="string"||
    !datos.referenciaPaypal.trim()||
    datos.referenciaPaypal.trim().length>150){
    throw error("Ingrese la referencia de PayPal.");
  }

  return {
    paypal:centavos/100,
    referenciaPaypal:datos.referenciaPaypal.trim()
  };
}

const MonedaSchema=new mongoose.Schema({
  fecha:{type:Date,required:true},
  sede:{
    type:String,
    enum:["TIENDITA","MONASTERIO"],
    default:"TIENDITA"
  },
  operacion:{type:String,required:true},
  factura:{type:Number,required:true},
  total:{type:Number,required:true},

  // PAGOS EN PESOS
  efectivoP:{type:Number,default:0},
  transferenciaP:{type:Number,default:0},
  referenciaP:{type:String,default:""},
  bancoP:{type:String,default:""},

  // PAGOS EN BOLÍVARES
  efectivoBs:{type:Number,default:0},
  transferenciaBs:{type:Number,default:0},
  referenciaTBs:{type:String,default:""},
  bancoTBs:{type:String,default:""},
  puntoBs:{type:Number,default:0},
  refPunto:{type:String,default:""},
  lotePunto:{type:String,default:""},
  pagomovilBs:{type:Number,default:0},
  referenciaPMBs:{type:String,default:""},
  bancoPMBs:{type:String,default:""},

  // PAGOS EN DÓLARES
  efectivoD:{type:Number,default:0},
  zelle:{type:Number,default:0},
  referenciaZ:{type:String,default:""},
  bancoZ:{type:String,default:""},
  paypal:{type:Number,default:0,min:0},
  referenciaPaypal:{type:String,default:"",trim:true,maxlength:150},

  // PAGOS EN BINANCE (USDT)
  binanceUSDT:{type:Number,default:0,min:0},
  referenciaBinance:{type:String,default:"",trim:true},
  tasaUSDT:{type:Number,default:1,min:0.00000001}

},{timestamps:true});

// VALIDAR PAYPAL
MonedaSchema.pre("validate",function(){
  this.set(normalizarPagoPaypal(this));
});

// IMPEDIR REFERENCIAS DUPLICADAS DE BINANCE
MonedaSchema.index({referenciaBinance:1},{
  unique:true,
  name:"referencia_binance_unica",
  partialFilterExpression:{
    binanceUSDT:{$gt:0},
    referenciaBinance:{$gt:""}
  }
});

export default mongoose.model("Moneda",MonedaSchema);