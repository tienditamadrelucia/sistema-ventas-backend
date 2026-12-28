import mongoose from "mongoose";
import {
  MONEDAS_BANCARIAS,
  METODOS_POR_MONEDA,
  METODOS_BANCARIOS
} from "./CuentaBancaria.js";

const {Schema}=mongoose;
export const importeEntero=n=>Number.isSafeInteger(n)&&n>=0;
export const fechaBancariaValida=f=>f instanceof Date&&
  Number.isFinite(f.getTime())&&f.getUTCHours()===0&&
  f.getUTCMinutes()===0&&f.getUTCSeconds()===0&&
  f.getUTCMilliseconds()===0;

const MovimientoBancarioSchema=new Schema({
  cuentaId:{type:Schema.Types.ObjectId,ref:"CuentaBancaria",required:true,immutable:true},
  moneda:{type:String,enum:MONEDAS_BANCARIAS,required:true,immutable:true},
  fecha:{type:Date,required:true,validate:fechaBancariaValida},
  tipo:{type:String,enum:["INGRESO","EGRESO"],default:"INGRESO",required:true},
  metodo:{type:String,enum:["",...METODOS_BANCARIOS],default:""},

  // CENTAVOS EN MONEDAS FIAT; 8 DECIMALES EN USDT
  montoUnidades:{type:Number,required:true,min:1,validate:importeEntero},
  referencia:{type:String,default:"",trim:true,maxlength:150},
  lote:{type:String,default:"",trim:true,maxlength:80},
  descripcion:{type:String,default:"",trim:true,maxlength:500},

  // IDENTIDAD ESTABLE PARA EVITAR IMPORTACIONES DUPLICADAS
  claveOrigen:{type:String,required:true,trim:true,immutable:true,maxlength:200},
  origen:{type:String,enum:["MANUAL","EXCEL","CSV","TABLA"],required:true,immutable:true},

  // CONTROL Y AUDITORÍA
  estado:{type:String,enum:["ACTIVO","ANULADO"],default:"ACTIVO",required:true},
  registradoPor:{type:Schema.Types.ObjectId,ref:"Usuario",required:true},
  modificadoPor:{type:Schema.Types.ObjectId,ref:"Usuario",default:null},
  anuladoPor:{type:Schema.Types.ObjectId,ref:"Usuario",default:null},
  fechaAnulacion:{type:Date,default:null},
  motivoAnulacion:{type:String,default:"",trim:true,maxlength:1000}
},{timestamps:true,optimisticConcurrency:true});

// VALIDACIONES
MovimientoBancarioSchema.pre("validate",function(){
  if(this.metodo&&!METODOS_POR_MONEDA[this.moneda]?.includes(this.metodo)){
    throw new Error("Método incompatible con la moneda.");
  }
  if(this.estado==="ANULADO"&&
    (!this.anuladoPor||!this.fechaAnulacion||!this.motivoAnulacion)){
    throw new Error("Registre responsable, fecha y motivo de la anulación.");
  }
  if(this.estado==="ACTIVO"&&
    (this.anuladoPor||this.fechaAnulacion||this.motivoAnulacion)){
    throw new Error("Un movimiento activo no debe contener datos de anulación.");
  }
});

MovimientoBancarioSchema.index({cuentaId:1,claveOrigen:1},{unique:true});
MovimientoBancarioSchema.index({cuentaId:1,fecha:1,estado:1});
MovimientoBancarioSchema.index({cuentaId:1,referencia:1});
export default mongoose.model("MovimientoBancario",MovimientoBancarioSchema);