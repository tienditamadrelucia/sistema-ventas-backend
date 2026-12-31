import mongoose from "mongoose";
const oid=mongoose.Schema.Types.ObjectId;
const articuloSchema=new mongoose.Schema({
  productoId:{type:oid,required:true,ref:"Producto"},
  codigo:Number,descripcion:String,medida:String,
  cantidad:{type:Number,required:true,min:0.000001},
  precio:{type:Number,required:true,min:0},
  total:{type:Number,required:true,min:0},
  pedidoId:{type:oid,default:null,ref:"Pedido"}
},{_id:false});
const responsableSchema=new mongoose.Schema({
  usuarioId:{type:oid,required:true},
  nombre:{type:String,required:true}
},{_id:false});
const preventaSchema=new mongoose.Schema({
  numero:{type:String,required:true},
  sede:{type:String,enum:["TIENDITA"],required:true},
  estado:{type:String,enum:["PENDIENTE","FACTURADA","ANULADA"],default:"PENDIENTE"},
  cliente:{type:String,required:true},
  nombreCliente:{type:String,required:true},
  articulos:{type:[articuloSchema],required:true},
  total:{type:Number,required:true,min:0},
  observaciones:{type:String,default:""},
  preparadaPor:{type:responsableSchema,required:true},
  facturadaPor:{type:responsableSchema,default:null},
  anuladaPor:{type:responsableSchema,default:null},
  motivoAnulacion:{type:String,default:""},
  fechaAnulacion:{type:Date,default:null},
  fechaFacturacion:{type:Date,default:null},
  factura:{type:Number,default:null},
  ventaId:{type:oid,default:null,ref:"ventas"},
  operacionIdFacturacion:{type:String,default:null},
  huellaFacturacion:{type:String,default:null,select:false},
  version:{type:Number,default:0},
  huella:{type:String,required:true,select:false}
},{timestamps:true,collection:"preventas"});
preventaSchema.index({sede:1,estado:1,createdAt:-1,_id:-1});
export default mongoose.model("Preventa",preventaSchema);
