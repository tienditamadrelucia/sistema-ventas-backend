import mongoose from "mongoose";
const {Schema}=mongoose;
const oid=Schema.Types.ObjectId;
const envioSchema=new Schema({
  numero:{type:String,required:true},
  fecha:{type:Date,required:true},
  origen:{type:String,default:"MONASTERIO",immutable:true},
  destino:{type:String,default:"TIENDITA",immutable:true},
  estado:{type:String,enum:["EN_TRANSITO","RECIBIDO","RECIBIDO_CON_DIFERENCIAS"],default:"EN_TRANSITO"},
  enviadoPor:{type:oid,required:true},
  nombreEnvio:{type:String,required:true},
  recibidoPor:{type:oid,default:null},
  nombreRecepcion:{type:String,default:""},
  fechaRecepcion:{type:Date,default:null},
  observaciones:{type:String,default:""},
  observacionesRecepcion:{type:String,default:""},
  pedidos:{type:[Schema.Types.Mixed],default:[]},
  huevos:{type:[Schema.Types.Mixed],default:[]},
  pollos:{type:[Schema.Types.Mixed],default:[]},
  otros:{type:[Schema.Types.Mixed],default:[]},
  documentoEntradaId:{type:oid,ref:"DocumentoInventario",default:null},
  documentoSalidaId:{type:oid,ref:"DocumentoInventario",default:null},
  referenciaEntrada:{type:String,default:""},
  referenciaSalida:{type:String,default:""},
  huella:{type:String,required:true,select:false},
  claveRecepcion:{type:String,default:null,select:false},
  huellaRecepcion:{type:String,default:null,select:false}
},{timestamps:true,optimisticConcurrency:true,collection:"enviosUnificados"});
envioSchema.index({estado:1,fecha:-1,_id:-1});
export default mongoose.model("EnvioUnificado",envioSchema);
