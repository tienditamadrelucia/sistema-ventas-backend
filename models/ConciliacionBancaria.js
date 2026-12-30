import mongoose from "mongoose";
import {SEDES_BANCARIAS,MONEDAS_BANCARIAS,METODOS_BANCARIOS,toleranciaValida} from "./CuentaBancaria.js";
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
// COPIA DE CADA MOVIMIENTO BANCARIO VINCULADO PARA AUDITORÍA
const MovimientoConciliadoSchema=new Schema({
  movimientoId:{type:Schema.Types.ObjectId,ref:"MovimientoBancario",required:true},
  fecha:{type:Date,required:true,validate:fechaBancariaValida},
  referencia:{type:String,default:"",trim:true,maxlength:150},
  lote:{type:String,default:"",trim:true,maxlength:80},
  metodo:{type:String,enum:["",...METODOS_BANCARIOS],default:""},
  montoUnidades:{type:Number,required:true,min:1,validate:importeEntero}
},{_id:false});
// RECONOCER TANTO VÍNCULOS ANTIGUOS COMO INDIVIDUALES Y AGRUPADOS
export function filtroMovimientosConciliacion(ids){
  return {$or:[
    {movimientoId:{$in:ids}},
    {"movimientosBanco.movimientoId":{$in:ids}}
  ]};
}
export function idsMovimientosConciliacion(c){
  return c.movimientosBanco?.length
    ?c.movimientosBanco.map(m=>m.movimientoId):[c.movimientoId];
}
const ConciliacionBancariaSchema=new Schema({
  cuentaId:{type:Schema.Types.ObjectId,ref:"CuentaBancaria",required:true},
  movimientoId:{type:Schema.Types.ObjectId,ref:"MovimientoBancario",required:true},
  movimientosBanco:{type:[MovimientoConciliadoSchema],default:[]},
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
  // CLAVES DE PAGOS CUYA REFERENCIA FUE VERIFICADA MANUALMENTE
  referenciasVerificadas:{type:[String],default:[]},
  // IMPORTES EN UNIDADES ENTERAS DE LA MONEDA
  montoBancoUnidades:{type:Number,required:true,min:1,validate:importeEntero},
  montoSistemaUnidades:{type:Number,default:0,validate:importeEntero},
  comisionUnidades:{type:Number,default:0,validate:importeEntero},
  diferenciaUnidades:{type:Number,default:0,validate:Number.isSafeInteger},
  // GUARDAR EL LÍMITE VIGENTE AL CONCILIAR; LOS DOCUMENTOS ANTIGUOS NO SE ALTERAN
  toleranciaAplicadaUnidades:{type:Number,default:null,validate:n=>n===null||toleranciaValida(n)},
  motivo:{type:String,default:"",trim:true,maxlength:1000},
  estado:{type:String,enum:["VIGENTE","REVERTIDA"],default:"VIGENTE",required:true},
  conciliadoPor:{type:Schema.Types.ObjectId,ref:"Usuario",required:true},
  fechaConciliacion:{type:Date,default:Date.now,required:true},
  revertidoPor:{type:Schema.Types.ObjectId,ref:"Usuario",default:null},
  fechaReversion:{type:Date,default:null},
  motivoReversion:{type:String,default:"",trim:true,maxlength:1000}
},{timestamps:true,optimisticConcurrency:true});
// LAS CONCILIACIONES ANTIGUAS CONSERVAN SU LÍMITE ORIGINAL; LAS NUEVAS GUARDAN EL VIGENTE
export function diferenciaCompatibleConciliacion(moneda,diferencia,tolerancia=99){
  return Number.isSafeInteger(diferencia)&&(diferencia===0||
    moneda==="BS"&&toleranciaValida(tolerancia)&&Math.abs(diferencia)<=tolerancia);
}
// VALIDAR VINCULACIÓN, IMPORTES Y TRAZABILIDAD
ConciliacionBancariaSchema.pre("validate",function(){
  if(this.toleranciaAplicadaUnidades!=null&&(!toleranciaValida(this.toleranciaAplicadaUnidades)||
    this.moneda!=="BS"&&this.toleranciaAplicadaUnidades!==0))throw new Error("Tolerancia de conciliación inválida.");
  const pagos=this.pagos||[],claves=new Set();
  const movimientos=this.movimientosBanco||[];
  if(movimientos.length){
    const ids=new Set(movimientos.map(m=>String(m.movimientoId)));
    const principal=movimientos.find(m=>String(m.movimientoId)===String(this.movimientoId));
    const suma=movimientos.reduce((s,m)=>s+m.montoUnidades,0);
    if(movimientos.length>20||ids.size!==movimientos.length||!principal||
      !importeEntero(suma)||suma!==this.montoBancoUnidades||
      +principal.fecha!==+this.fechaBanco||principal.referencia!==this.referenciaBanco||
      principal.lote!==this.loteBanco){
      throw new Error("Revise los movimientos bancarios vinculados.");
    }
    if(movimientos.length>1&&(this.tipo!=="PAGOS"||this.modo!=="MANUAL"||
      this.tipoMovimientoBanco!=="INGRESO"||!pagos.length||
      this.comisionUnidades!==0||!diferenciaCompatibleConciliacion(this.moneda,this.diferenciaUnidades,this.toleranciaAplicadaUnidades??99)||!this.motivo)){
      throw new Error("La agrupación requiere pagos compatibles, diferencia admisible y confirmación administrativa.");
    }
  }
  let total=0;
  for(const p of pagos){
    const clave=String(p.monedaId)+":"+p.campo;
    if(p.clave!==clave||claves.has(clave)||CAMPOS_MONEDA[p.campo]!==this.moneda){
      throw new Error("Pago duplicado o incompatible con la conciliación.");
    }
    claves.add(clave);
    total+=p.montoUnidades;
  }
  const referencias=this.referenciasVerificadas||[];
  if(new Set(referencias).size!==referencias.length||referencias.some(k=>!claves.has(k))||
    referencias.length&&(this.tipo!=="PAGOS"||this.modo!=="MANUAL"||!this.motivo||
    this.comisionUnidades!==0||!diferenciaCompatibleConciliacion(this.moneda,this.diferenciaUnidades,this.toleranciaAplicadaUnidades??99))){
    throw new Error("Revise la verificación manual de referencias.");
  }
  if(!importeEntero(total))throw new Error("Total de pagos inválido.");
  if(this.tipo==="PAGOS"){
    if(this.tipoMovimientoBanco!=="INGRESO"||!pagos.length||pagos.length>500||this.clasificacion||this.sedeClasificacion||
      total!==this.montoSistemaUnidades||this.comisionUnidades>total){
      throw new Error("Revise los pagos y la comisión.");
    }
    const diferencia=this.montoBancoUnidades-(total-this.comisionUnidades);
    if(!Number.isSafeInteger(diferencia)||diferencia!==this.diferenciaUnidades){
      throw new Error("La diferencia no coincide con los importes.");
    }
    if(this.modo==="AUTOMATICA"&&(diferencia!==0||this.comisionUnidades!==0||pagos.length!==1)){
      throw new Error("La conciliación automática requiere un pago exacto sin comisión.");
    }
    if((diferencia!==0||this.comisionUnidades>0)&&!this.motivo){
      throw new Error("Justifique la diferencia o la comisión bancaria.");
    }
  }else if(pagos.length||!CLASIFICACIONES_BANCARIAS.includes(this.clasificacion)||
    (this.clasificacion==="OTRO"&&!this.motivo)||
    (this.tipo==="OTRO_INGRESO"&&this.tipoMovimientoBanco!=="INGRESO")||
    this.modo!=="MANUAL"||this.montoSistemaUnidades!==0||this.comisionUnidades!==0||this.diferenciaUnidades!==0){
    throw new Error("Complete la clasificación del movimiento sin factura.");
  }
  if(this.estado==="REVERTIDA"&&(!this.revertidoPor||!this.fechaReversion||!this.motivoReversion)){
    throw new Error("Indique responsable, fecha y motivo de reversión.");
  }
  if(this.estado==="VIGENTE"&&(this.revertidoPor||this.fechaReversion||this.motivoReversion)){
    throw new Error("Una conciliación vigente no tiene datos de reversión.");
  }
});
// UN MOVIMIENTO BANCARIO SOLO PUEDE TENER UNA CONCILIACIÓN VIGENTE
ConciliacionBancariaSchema.index({movimientoId:1},{
  unique:true,partialFilterExpression:{estado:"VIGENTE"}
});
// TAMBIÉN IMPEDIR DUPLICADOS EN MOVIMIENTOS SECUNDARIOS DE UN GRUPO
ConciliacionBancariaSchema.index({"movimientosBanco.movimientoId":1},{
  unique:true,partialFilterExpression:{estado:"VIGENTE","movimientosBanco.movimientoId":{$exists:true}}
});
// CADA PARTE ELECTRÓNICA DE UN PAGO SOLO SE CONCILIA UNA VEZ
ConciliacionBancariaSchema.index({"pagos.clave":1},{
  unique:true,partialFilterExpression:{estado:"VIGENTE","pagos.clave":{$exists:true}}
});
ConciliacionBancariaSchema.index({cuentaId:1,fechaBanco:1,estado:1});
export default mongoose.model("ConciliacionBancaria",ConciliacionBancariaSchema);
