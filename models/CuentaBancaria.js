import mongoose from "mongoose";
export const SEDES_BANCARIAS=["TIENDITA","MONASTERIO"];
export const METODOS_POR_MONEDA={
  COP:["TRANSFERENCIA"],
  BS:["TRANSFERENCIA","PAGO_MOVIL","PUNTO"],
  USD:["ZELLE","PAYPAL"],
  USDT:["BINANCE"]
};
export const MONEDAS_BANCARIAS=Object.keys(METODOS_POR_MONEDA);
export const METODOS_BANCARIOS=[...new Set(Object.values(METODOS_POR_MONEDA).flat())];
// TOLERANCIA ADMINISTRATIVA EN CÉNTIMOS DE BOLÍVAR
export const TOLERANCIA_INICIAL_BS=500;
export const TOLERANCIA_MAXIMA_BS=10000;
export const toleranciaValida=n=>Number.isSafeInteger(n)&&n>=0&&n<=TOLERANCIA_MAXIMA_BS;
export function toleranciaCuenta(cuenta){
  if(cuenta.moneda!=="BS")return 0;
  const n=cuenta.toleranciaConciliacionUnidades??TOLERANCIA_INICIAL_BS;
  return toleranciaValida(n)?n:null;
}
const CuentaBancariaSchema=new mongoose.Schema({
  codigo:{type:String,required:true,trim:true,uppercase:true,immutable:true,maxlength:50},
  nombre:{type:String,required:true,trim:true,maxlength:120},
  banco:{type:String,required:true,trim:true,maxlength:120},
  titular:{type:String,default:"",trim:true,maxlength:120},
  identificacion:{type:String,default:"",trim:true,maxlength:80},
  moneda:{type:String,enum:MONEDAS_BANCARIAS,required:true,immutable:true},
  sedeTitular:{type:String,enum:[...SEDES_BANCARIAS,"COMPARTIDA"],required:true},
  sedesOperacion:{type:[String],enum:SEDES_BANCARIAS,required:true},
  metodos:{type:[String],enum:METODOS_BANCARIOS,required:true},
  activa:{type:Boolean,default:true},
  toleranciaConciliacionUnidades:{type:Number,default:function(){return this.moneda==="BS"?TOLERANCIA_INICIAL_BS:0;},validate:toleranciaValida},
  toleranciaAnteriorUnidades:{type:Number,default:null,validate:n=>n===null||toleranciaValida(n)},
  fechaCambioTolerancia:{type:Date,default:null},
  cambioToleranciaPor:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",default:null},
  creadoPor:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",required:true},
  modificadoPor:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",default:null}
},{timestamps:true,optimisticConcurrency:true});
// VALIDAR CUENTA Y MÉTODOS COMPATIBLES
CuentaBancariaSchema.pre("validate",function(){
  if(this.moneda!=="BS"&&this.toleranciaConciliacionUnidades!==0)throw new Error("La tolerancia solo se configura en bolívares.");
  if(!this.sedesOperacion?.length||new Set(this.sedesOperacion).size!==this.sedesOperacion.length){
    throw new Error("Seleccione las sedes de operación sin repetirlas.");
  }
  if(!this.metodos?.length||new Set(this.metodos).size!==this.metodos.length||
    this.metodos.some(m=>!METODOS_POR_MONEDA[this.moneda]?.includes(m))){
    throw new Error("Seleccione métodos compatibles con la moneda de la cuenta.");
  }
});
CuentaBancariaSchema.index({codigo:1},{unique:true});
CuentaBancariaSchema.index({sedesOperacion:1,activa:1,moneda:1});
export default mongoose.model("CuentaBancaria",CuentaBancariaSchema);
