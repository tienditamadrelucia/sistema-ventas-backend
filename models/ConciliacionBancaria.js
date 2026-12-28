import mongoose from "mongoose";
import {SEDES_BANCARIAS,MONEDAS_BANCARIAS} from "./CuentaBancaria.js";
import {importeEntero,fechaBancariaValida} from "./MovimientoBancario.js";

const {Schema}=mongoose;

const CAMPOS_MONEDA={
  transferenciaP:"COP",transferenciaBs:"BS",pagomovilBs:"BS",
  puntoBs:"BS",zelle:"USD",paypal:"USD",binanceUSDT:"USDT"
};

export const CLASIFICACIONES_BANCARIAS=[
  "TRASPASO_PROPIO","CAMBIO_MONEDA","DONACION","PARTICIPACION",
  "COMISION_BANCARIA","PAGO_PROVEEDOR","OTRO"
];

// COPIA DEL PAGO ORIGINAL PARA AUDITORÍA
const PagoConciliadoSchema=new Schema({
  monedaId:{type:Schema.Types.ObjectId,ref:"Moneda",required:true},
  campo:{type:String,enum:Object.keys(CAMPOS_MONEDA),required:true},
  clave:{type:String,required:true},
  sede:{type:String,enum:SEDES_BANCARIAS,required:true},
  fecha:{type:Date,required:true,validate:fechaBancariaValida},
  factura:{type:Number,required:true},
  operacion:{type:String,required:true},
  referencia:{type:String,default:""},
  banco:{type:String,default:""},
  lote:{type:String,default:""},
  montoUnidades:{type:Number,required:true,min:1,validate:importeEntero}
},{_id:false});

// MODELO PRINCIPAL
const ConciliacionBancariaSchema=new Schema({
  cuentaId:{type:Schema.Types.ObjectId,ref:"CuentaBancaria",required:true},
  movimientoId:{type:Schema.Types.ObjectId,ref:"MovimientoBancario",required:true},
  moneda:{type:String,enum:MONEDAS_BANCARIAS,required:true},
  fechaBanco:{type:Date,required:true,validate:fechaBancariaValida},
  referenciaBanco:{type:String,default:"",trim:true,maxlength:150},
  loteBanco:{type:String,default:"",trim:true,maxlength:80},
  tipo:{type:String,enum:["PAGOS","OTRO_INGRESO","SIN_FACTURA"],required:true},
  tipoMovimientoBanco:{type:String,enum:["INGRESO","EGRESO"],default:"INGRESO",required:true},
  clasificacion:{type:String,enum:["",...CLASIFICACIONES_BANCARIAS],default:""},
  sedeClasificacion:{type:String,enum:["",...SEDES_BANCARIAS],default:""},
  modo:{type:String,enum:["AUTOMATICA","MANUAL"],required:true},
  pagos:{type:[PagoConciliadoSchema],default:[]},

  // IMPORTES
  montoBancoUnidades:{type:Number,required:true,min:1,validate:importeEntero},
  montoSistemaUnidades:{type:Number,default:0,validate:importeEntero},
  comisionUnidades:{type:Number,default:0,validate:importeEntero},
  diferenciaUnidades:{type:Number,default:0,validate:Number.isSafeInteger},
  motivo:{type:String,default:"",trim:true,maxlength:1000},

  // CONTROL DE CONCILIACIÓN
  estado:{type:String,enum:["VIGENTE","REVERTIDA"],default:"VIGENTE",required:true},
  conciliadoPor:{type:Schema.Types.ObjectId,ref:"Usuario",required:true},
  fechaConciliacion:{type:Date,default:Date.now,required:true},
  revertidoPor:{type:Schema.Types.ObjectId,ref:"Usuario",default:null},
  fechaReversion:{type:Date,default:null},
  motivoReversion:{type:String,default:"",trim:true,maxlength:1000}
},{timestamps:true,optimisticConcurrency:true});

// VALIDAR VINCULACIÓN, IMPORTES Y TRAZABILIDAD
ConciliacionBancariaSchema.pre("validate",function(){
  const pagos=this.pagos||[],claves=new Set();
  let total=0;

  for(const p of pagos){
    const clave=String(p.monedaId)+":"+p.campo;
    if(p.clave!==clave||claves.has(clave)||CAMPOS_MONEDA[p.campo]!==this.moneda){
      throw new Error("Pago duplicado o incompatible con la conciliación.");
    }
    claves.add(clave);
    total+=p.montoUnidades;
  }

  if(!importeEntero(total)){
    throw new Error("Total de pagos inválido.");
  }

  // CONCILIACIÓN DE VENTAS
  if(this.tipo==="PAGOS"){
    if(this.tipoMovimientoBanco!=="INGRESO"||
      !pagos.length||this.clasificacion||this.sedeClasificacion||
      total!==this.montoSistemaUnidades||this.comisionUnidades>total){
      throw new Error("Revise los pagos y la comisión.");
    }

    const diferencia=this.montoBancoUnidades-(total-this.comisionUnidades);

    if(!Number.isSafeInteger(diferencia)||diferencia!==this.diferenciaUnidades){
      throw new Error("La diferencia no coincide con los importes.");
    }

    if(this.modo==="AUTOMATICA"&&
      (diferencia!==0||this.comisionUnidades!==0||pagos.length!==1)){
      throw new Error("La conciliación automática requiere un pago exacto sin comisión.");
    }

    if((diferencia!==0||this.comisionUnidades>0)&&!this.motivo){
      throw new Error("Justifique la diferencia o la comisión bancaria.");
    }

  // MOVIMIENTOS SIN FACTURA
  }else if(
    pagos.length||
    !CLASIFICACIONES_BANCARIAS.includes(this.clasificacion)||
    (this.clasificacion==="OTRO"&&!this.motivo)||
    (this.tipo==="OTRO_INGRESO"&&this.tipoMovimientoBanco!=="INGRESO")||
    this.modo!=="MANUAL"||
    this.montoSistemaUnidades!==0||
    this.comisionUnidades!==0||
    this.diferenciaUnidades!==0
  ){
    throw new Error("Complete la clasificación del movimiento sin factura.");
  }

  // CONTROL DE REVERSIÓN
  if(this.estado==="REVERTIDA"&&
    (!this.revertidoPor||!this.fechaReversion||!this.motivoReversion)){
    throw new Error("Indique responsable, fecha y motivo de reversión.");
  }

  if(this.estado==="VIGENTE"&&
    (this.revertidoPor||this.fechaReversion||this.motivoReversion)){
    throw new Error("Una conciliación vigente no tiene datos de reversión.");
  }
});

// UN MOVIMIENTO SOLO PUEDE TENER UNA CONCILIACIÓN VIGENTE
ConciliacionBancariaSchema.index({movimientoId:1},{
  unique:true,
  partialFilterExpression:{estado:"VIGENTE"}
});

// CADA PARTE ELECTRÓNICA DE UN PAGO SOLO SE CONCILIA UNA VEZ
ConciliacionBancariaSchema.index({"pagos.clave":1},{
  unique:true,
  partialFilterExpression:{
    estado:"VIGENTE",
    "pagos.clave":{$exists:true}
  }
});

ConciliacionBancariaSchema.index({cuentaId:1,fechaBanco:1,estado:1});

export default mongoose.model("ConciliacionBancaria",ConciliacionBancariaSchema);