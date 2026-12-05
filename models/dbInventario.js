
import mongoose from "mongoose";
const InventarioSchema=new mongoose.Schema({
  fecha:{type:Date,required:true},
  sede:{type:String,enum:["TIENDITA","MONASTERIO"],default:"TIENDITA"},
  categoria:{type:String,required:true},
  productoId:{type:String,required:true},
  stockReal:{type:Number,required:true},
  stockFisico:{type:mongoose.Schema.Types.Mixed,default:""},
  observacion:{type:String,default:""},
  estado:{type:String,enum:["PENDIENTE_REVISION","EN_PROCESO","FINALIZADO"],default:"PENDIENTE_REVISION"},
  finalizadoPor:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",default:null},
  fechaFinalizacion:{type:Date,default:null},
  cierre:{type:String,enum:["N","S"],default:"N"}
},{timestamps:true});
InventarioSchema.index({sede:1,fecha:1,categoria:1});
export default mongoose.model("Inventario",InventarioSchema);
