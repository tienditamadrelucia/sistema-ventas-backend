import mongoose from "mongoose";
const {Schema}=mongoose;
const detalleSchema=new Schema({
  productoId:{type:Schema.Types.ObjectId,ref:"Producto",required:true},
  codigo:{type:Number,required:true},
  descripcion:{type:String,required:true,trim:true},
  categoria:{type:String,default:""},
  unidad:{type:String,default:""},
  cantidad:{
    type:Number,required:true,
    validate:{
      validator:valor=>Number.isFinite(valor)&&valor>0,
      message:"La cantidad debe ser mayor que cero."
    }
  },
  precioVenta:{
    type:Number,default:undefined,
    validate:{
      validator:valor=>valor===undefined||(Number.isFinite(valor)&&valor>=0),
      message:"El precio de venta no es válido."
    }
  },
  entradaId:{type:Schema.Types.ObjectId,ref:"Entrada",default:null},
  salidaId:{type:Schema.Types.ObjectId,ref:"dbSalidas",default:null},
  // IDENTIFICACIÓN DE ENTRADAS AUTOMÁTICAS DE PEDIDOS
  pedidoId:{type:Schema.Types.ObjectId,ref:"Pedido",default:undefined},
  despachoPedidoId:{type:Schema.Types.ObjectId,ref:"EnvioPedido",default:undefined},
  articuloPedidoId:{type:Schema.Types.ObjectId,default:undefined},
  numeroPedido:{type:Number,default:undefined},
  numeroDespachoPedido:{type:Number,default:undefined}
});
const revisionSchema=new Schema({
  accion:{type:String,enum:["VERIFICAR","REABRIR"],required:true},
  usuarioId:{type:Schema.Types.ObjectId,ref:"Usuario",required:true},
  fecha:{type:Date,default:Date.now},
  observacion:{type:String,trim:true,maxlength:2000,default:""}
},{_id:false});
const documentoSchema=new Schema({
  envioUnificadoId:{type:mongoose.Schema.Types.ObjectId,ref:"EnvioUnificado",default:undefined},
  tipo:{type:String,enum:["ENTRADA","SALIDA"],required:true},
  referencia:{type:String,required:true,trim:true,immutable:true},
  fecha:{type:Date,required:true},
  sede:{type:String,enum:["TIENDITA","MONASTERIO"],required:true},
  motivo:{type:String,required:true,trim:true,maxlength:100},
  observaciones:{type:String,trim:true,maxlength:2000,default:""},
  detalles:{
    type:[detalleSchema],
    required:true,
    validate:{
      validator:function(detalles){
        if(!detalles.length||detalles.length>200)return false;
        const manuales=new Set();
        const pedidos=new Set();
        const movimientos=new Set();
        for(const detalle of detalles){
          const esPedido=detalle.pedidoId!=null||detalle.despachoPedidoId!=null||detalle.articuloPedidoId!=null||detalle.numeroPedido!=null||detalle.numeroDespachoPedido!=null;
          if(esPedido){
            if(!detalle.pedidoId||!detalle.despachoPedidoId||!detalle.articuloPedidoId||!detalle.entradaId)return false;
            if(!Number.isSafeInteger(detalle.numeroPedido)||detalle.numeroPedido<=0)return false;
            if(!Number.isSafeInteger(detalle.numeroDespachoPedido)||detalle.numeroDespachoPedido<=0)return false;
            const clave=`${detalle.despachoPedidoId}:${detalle.articuloPedidoId}`;
            if(pedidos.has(clave))return false;
            pedidos.add(clave);
          }else{
            const clave=String(detalle.productoId);
            if(manuales.has(clave))return false;
            manuales.add(clave);
          }
          const movimiento=detalle.entradaId||detalle.salidaId;
          if(movimiento){
            const clave=String(movimiento);
            if(movimientos.has(clave))return false;
            movimientos.add(clave);
          }
        }
        return true;
      },
      message:"Incluya entre 1 y 200 artículos, sin repetir productos manuales ni movimientos de pedidos."
    }
  },
  estado:{type:String,enum:["PENDIENTE","VERIFICADO"],default:"PENDIENTE",required:true},
  registradoPor:{type:Schema.Types.ObjectId,ref:"Usuario",required:true,immutable:true},
  verificadoPor:{type:Schema.Types.ObjectId,ref:"Usuario",default:null},
  fechaVerificacion:{type:Date,default:null},
  historialRevision:{type:[revisionSchema],default:[]},
  cierre:{type:String,enum:["N","S"],default:"N"},
  claveOperacion:{type:String,required:true,immutable:true},
  firmaOperacion:{type:String,required:true,immutable:true}
},{
  timestamps:true,
  optimisticConcurrency:true,
  collection:"documentosInventario"
});
documentoSchema.index({referencia:1},{unique:true});
documentoSchema.index({registradoPor:1,claveOperacion:1},{unique:true});
documentoSchema.index({sede:1,fecha:-1,_id:-1});
documentoSchema.index({estado:1,sede:1,fecha:-1});
documentoSchema.pre("validate",function(){
  if(this.estado==="VERIFICADO"&&(!this.verificadoPor||!this.fechaVerificacion)){
    throw new Error("Debe quedar registrado quién verificó el documento y cuándo.");
  }
  if(this.estado==="PENDIENTE"&&(this.verificadoPor||this.fechaVerificacion)){
    throw new Error("Un documento pendiente no puede conservar una verificación activa.");
  }
  for(const detalle of this.detalles||[]){
    if((this.tipo==="ENTRADA"&&detalle.salidaId)||(this.tipo==="SALIDA"&&detalle.entradaId)){
      throw new Error("El movimiento vinculado no corresponde al tipo de documento.");
    }
    const esPedido=detalle.pedidoId!=null||detalle.despachoPedidoId!=null||detalle.articuloPedidoId!=null||detalle.numeroPedido!=null||detalle.numeroDespachoPedido!=null;
    if(esPedido&&(this.tipo!=="ENTRADA"||this.sede!=="TIENDITA")){
      throw new Error("Los movimientos automáticos de pedidos corresponden a entradas de la Tiendita.");
    }
  }
});
export default mongoose.model("DocumentoInventario",documentoSchema);