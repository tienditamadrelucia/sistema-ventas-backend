import mongoose from "mongoose";
const entradaSchema=new mongoose.Schema({
  envioUnificadoId:{type:mongoose.Schema.Types.ObjectId,ref:"EnvioUnificado",default:undefined},
  fecha:{type:Date,required:true},
  categoria:{type:String},
  productoId:{type:mongoose.Schema.Types.ObjectId,ref:"Producto",required:true},
  codigo:{type:Number},
  cantidad:{type:Number,required:true},
  precioCompra:{type:Number},
  precioVenta:{type:Number},
  observacion:{type:String,required:true},
  sede:{type:String,enum:["TIENDITA","MONASTERIO"],default:"TIENDITA",required:true},
  cierre:{type:String,default:"N"},
  // COMPRAS
  gastoId:{type:mongoose.Schema.Types.ObjectId,ref:"Gastos",default:undefined},
  monedaCompra:{type:String,enum:["D","P","Bs"],default:undefined},
  costoUnitarioMoneda:{type:Number,min:0,default:undefined},
  tasaCambioCompra:{type:Number,min:0,default:undefined},
  // CONTROL DE POLLOS
  loteId:{type:mongoose.Schema.Types.ObjectId,ref:"LoteCrianza",default:null},
  produccionId:{type:mongoose.Schema.Types.ObjectId,ref:"ProduccionPollo",default:null},
  envioId:{type:mongoose.Schema.Types.ObjectId,ref:"EnvioLote",default:null},
  presentacionProduccion:{type:String,enum:["PIEZA","PAQUETE_DOS","SOLO_PESO"],default:undefined},
  cantidadPresentaciones:{type:Number,default:null},
  // CONTROL DE HUEVOS
  conciliacionHuevosId:{type:mongoose.Schema.Types.ObjectId,ref:"ConciliacionHuevos",default:undefined},
  grupoGallinasId:{type:mongoose.Schema.Types.ObjectId,ref:"GrupoGallinas",default:undefined},
  movimientoHuevosId:{type:mongoose.Schema.Types.ObjectId,ref:"MovimientoHuevos",default:undefined},
  huevosUnidades:{
    type:Number,min:1,default:undefined,
    validate:{validator:Number.isSafeInteger,message:"La cantidad de huevos debe ser un número entero."}
  },
  // ENTRADAS AUTOMÁTICAS DE PEDIDOS
  pedidoId:{type:mongoose.Schema.Types.ObjectId,ref:"Pedido",default:undefined},
  despachoPedidoId:{type:mongoose.Schema.Types.ObjectId,ref:"EnvioPedido",default:undefined},
  articuloPedidoId:{type:mongoose.Schema.Types.ObjectId,default:undefined},
  numeroPedido:{type:Number,default:undefined},
  numeroDespachoPedido:{type:Number,default:undefined},
  responsableRecepcion:{
    type:new mongoose.Schema({
      usuarioId:{type:mongoose.Schema.Types.ObjectId,ref:"Usuario",required:true},
      usuario:{type:String,required:true},
      nombre:{type:String,required:true}
    },{_id:false}),
    default:undefined
  }
},{timestamps:true});
// VALIDACIÓN DE ENTRADAS DE HUEVOS
entradaSchema.pre("validate",function(){
  const esEntradaHuevos=this.conciliacionHuevosId||this.movimientoHuevosId||this.grupoGallinasId||this.huevosUnidades!==undefined;
  if(!esEntradaHuevos)return;
  const cantidadValida=Number.isFinite(this.cantidad)&&Number.isSafeInteger(this.huevosUnidades)&&this.huevosUnidades>0&&Math.abs(this.cantidad*30-this.huevosUnidades)<=0.00001;
  const vinculacionAjena=this.loteId||this.produccionId||this.envioId||this.gastoId||this.pedidoId||this.despachoPedidoId;
  if(this.conciliacionHuevosId){
    if(!cantidadValida||vinculacionAjena||this.movimientoHuevosId||this.grupoGallinasId){
      throw new Error("Entrada de conciliación de huevos inconsistente.");
    }
    return;
  }
  if(!cantidadValida||vinculacionAjena||!this.movimientoHuevosId||!this.grupoGallinasId){
    throw new Error("La entrada de huevos no coincide con su registro de producción o recepción.");
  }
});
// VALIDACIÓN DE ENTRADAS AUTOMÁTICAS DE PEDIDOS
entradaSchema.pre("validate",function(){
  const esPedido=this.pedidoId!=null||this.despachoPedidoId!=null||this.articuloPedidoId!=null||this.numeroPedido!=null||this.numeroDespachoPedido!=null||this.responsableRecepcion!=null;
  if(!esPedido)return;
  if(!this.pedidoId||!this.despachoPedidoId||!this.articuloPedidoId||!this.responsableRecepcion){
    throw new Error("La entrada automática debe estar vinculada al pedido, despacho, artículo y responsable.");
  }
  if(!Number.isSafeInteger(this.numeroPedido)||this.numeroPedido<=0||!Number.isSafeInteger(this.numeroDespachoPedido)||this.numeroDespachoPedido<=0){
    throw new Error("La numeración del pedido o despacho no es válida.");
  }
  if(this.sede!=="TIENDITA"){
    throw new Error("Las entradas automáticas de pedidos corresponden únicamente a la Tiendita.");
  }
  if(!Number.isFinite(this.cantidad)||this.cantidad<=0){
    throw new Error("La cantidad recibida del pedido debe ser mayor que cero.");
  }
  if(this.gastoId||this.loteId||this.produccionId||this.envioId||this.conciliacionHuevosId||this.movimientoHuevosId||this.grupoGallinasId||this.huevosUnidades!==undefined){
    throw new Error("La entrada del pedido no puede estar vinculada a compras, lotes o movimientos especiales.");
  }
});
// ÍNDICES EXISTENTES
entradaSchema.index({grupoGallinasId:1,sede:1,fecha:1});
entradaSchema.index({movimientoHuevosId:1});
entradaSchema.index({conciliacionHuevosId:1},{unique:true,sparse:true});
// ÍNDICES DE PEDIDOS
entradaSchema.index({pedidoId:1},{sparse:true});
entradaSchema.index(
  {despachoPedidoId:1,articuloPedidoId:1},
  {
    unique:true,
    partialFilterExpression:{
      despachoPedidoId:{$type:"objectId"},
      articuloPedidoId:{$type:"objectId"}
    }
  }
);
export default mongoose.model("Entrada",entradaSchema);