import mongoose from "mongoose";
const ProductoSchema=new mongoose.Schema({
  codigo:{type:Number,required:true},
  sede:{type:String,enum:["TIENDITA","MONASTERIO"],default:"TIENDITA",required:true},
  descripcion:String,
  categoria:String,
  medida:String,
  stock:Number,
  fechaIngreso:Date,
  costo:Number,
  venta:Number,
  precioanterior:Number,
  foto:String,
  origen:{type:String,enum:["COMPRADO","PRODUCCION_MONASTERIO"],default:"COMPRADO"},
  generaParticipacion:{type:Boolean,default:false},
  beneficiarioParticipacion:{type:String,enum:["TIENDITA","MONASTERIO","NINGUNO"],default:"NINGUNO"},
  tipoParticipacion:{type:String,enum:["NINGUNA","PORCENTAJE","MONTO_FIJO"],default:"NINGUNA"},
  valorParticipacion:{type:Number,default:0},
  actividadProductiva:{type:mongoose.Schema.Types.ObjectId,ref:"ActividadProductiva",default:null},
  disponibleParaPedidos:{type:Boolean,default:false},
  categoriaPedido:{type:String,enum:["NINGUNA","ORNAMENTOS","MANUALIDADES","GRANJA","COMIDAS"],default:"NINGUNA"},
  tipoFormularioPedido:{type:String,enum:["GENERAL","ORNAMENTO","MANTEL","COMBO","EMPLATADO","PONCHE"],default:"GENERAL"}
});
ProductoSchema.index({sede:1,codigo:1},{unique:true});
export default mongoose.model("Producto",ProductoSchema); 