import mongoose from "mongoose";
const detalleSchema=new mongoose.Schema({
  vendidoId:{type:mongoose.Schema.Types.ObjectId,ref:"vendidos",required:true},
  factura:{type:Number,required:true},
  fechaVenta:{type:Date,required:true},
  productoId:{type:mongoose.Schema.Types.ObjectId,ref:"Producto",required:true},
  codigo:{type:Number,required:true},
  descripcion:{type:String,required:true},
  cantidad:{type:Number,required:true,min:0.001},
  loteId:{type:mongoose.Schema.Types.ObjectId,ref:"LoteCrianza",required:true},
  presentacionProduccion:{type:String,enum:["PIEZA","PAQUETE_DOS","SOLO_PESO"],required:true},
  cantidadPresentaciones:{type:Number,default:null,min:1,validate:{
    validator:v=>v==null||Number.isSafeInteger(v),
    message:"La cantidad de presentaciones debe ser entera."
  }},
  antes:{type:mongoose.Schema.Types.Mixed,required:true},
  despues:{type:mongoose.Schema.Types.Mixed,required:true}
},{_id:false});
detalleSchema.pre("validate",function(){
  if(this.presentacionProduccion==="SOLO_PESO"){
    if(this.cantidadPresentaciones!=null)throw new Error("El producto se controla solamente por peso.");
  }else if(!Number.isSafeInteger(this.cantidadPresentaciones)||this.cantidadPresentaciones<=0){
    throw new Error("Indique las piezas o paquetes vendidos.");
  }
});
const ConciliacionPollosSchema=new mongoose.Schema({
  fecha:{type:Date,default:Date.now,required:true},
  sede:{type:String,enum:["MONASTERIO","TIENDITA"],required:true},
  tipo:{type:String,enum:["VINCULAR_VENTAS"],default:"VINCULAR_VENTAS"},
  usuario:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",required:true},
  motivo:{type:String,required:true,trim:true,maxlength:2000},
  claveOperacion:{type:String,required:true},
  firma:{type:String,required:true},
  detalles:{type:[detalleSchema],required:true,validate:{
    validator:v=>Array.isArray(v)&&v.length>0&&new Set(v.map(d=>String(d.vendidoId))).size===v.length,
    message:"Debe incluir ventas válidas sin duplicarlas."
  }}
},{timestamps:true});
ConciliacionPollosSchema.index({usuario:1,claveOperacion:1},{unique:true});
ConciliacionPollosSchema.index({sede:1,fecha:-1});
ConciliacionPollosSchema.index({"detalles.loteId":1});
ConciliacionPollosSchema.index({"detalles.vendidoId":1});
export default mongoose.model("ConciliacionPollos",ConciliacionPollosSchema);