
import mongoose from "mongoose";
const {Schema}=mongoose;
const cantidad={
  type:Number,required:true,min:0,
  validate:{validator:Number.isFinite,message:"Las cantidades del cierre deben ser números válidos."}
};
const cantidadOpcional={
  type:Number,default:null,
  validate:{validator:v=>v===null||Number.isFinite(v),message:"Cantidad inválida."}
};
const detalleSchema=new Schema({
  productoId:{type:Schema.Types.ObjectId,ref:"Producto",required:true},
  codigo:{type:Number,required:true},
  descripcion:{type:String,required:true},
  unidad:{type:String,default:""},
  stockInicial:{...cantidadOpcional,min:0},
  entradas:{...cantidad},
  salidas:{...cantidad},
  ventasContado:{...cantidad},
  ventasCredito:{...cantidad},
  stockTeorico:{...cantidadOpcional},
  stockFisico:{...cantidadOpcional,min:0},
  diferenciaInventario:{...cantidadOpcional},
  stockFinal:{...cantidad},
  origenStockInicial:{
    type:String,
    enum:["CIERRE_ANTERIOR","APERTURA_CONFIRMADA","RECONSTRUIDO_DESDE_FISICO","APERTURA_DESCONOCIDA"],
    default:null
  },
  observacionConciliacion:{type:String,trim:true,maxlength:2000,default:""},
  inventarioIds:[{type:Schema.Types.ObjectId,ref:"Inventario"}],
  versionProductoAntes:{type:Number,required:true,min:0}
},{_id:false});
const cierreSchema=new Schema({
  sede:{type:String,enum:["TIENDITA","MONASTERIO"],required:true},
  anio:{type:Number,required:true,min:2000,max:9999,validate:Number.isSafeInteger},
  mes:{type:Number,required:true,min:1,max:12,validate:Number.isSafeInteger},
  fechaInicio:{type:Date,required:true},
  fechaFin:{type:Date,required:true},
  fechaBaseStock:{type:Date,required:true},
  origenBase:{
    type:String,
    enum:["CIERRE_ANTERIOR","APERTURA_CONFIRMADA","APERTURA_RECONSTRUIDA","APERTURA_PARCIAL_DESCONOCIDA"],
    required:true
  },
  tipoCierre:{
    type:String,
    enum:["ORDINARIO","CONCILIADO_FISICO"],
    default:"ORDINARIO",
    required:true
  },
  fechaInventarioFisico:{type:Date,default:null},
  cierreAnteriorId:{type:Schema.Types.ObjectId,ref:"CierreInventario",default:null},
  observacionBase:{type:String,trim:true,maxlength:2000,default:""},
  detalles:{
    type:[detalleSchema],required:true,
    validate:{
      validator:lista=>Array.isArray(lista)&&lista.length>0&&new Set(lista.map(fila=>String(fila.productoId))).size===lista.length,
      message:"El cierre debe contener productos sin repetir."
    }
  },
  cerradoPor:{type:Schema.Types.ObjectId,ref:"Usuario",required:true},
  cerradoEl:{type:Date,default:Date.now,required:true},
  claveOperacion:{type:String,required:true},
  firmaOperacion:{type:String,required:true}
},{
  timestamps:true,
  collection:"cierresInventario",
  optimisticConcurrency:true
});
cierreSchema.index({sede:1,anio:1,mes:1},{unique:true});
cierreSchema.index({cerradoPor:1,claveOperacion:1},{unique:true});
cierreSchema.pre("validate",function(){
  const inicio=new Date(Date.UTC(this.anio,this.mes-1,1));
  const fin=new Date(Date.UTC(this.anio,this.mes,1));
  const tolerancia=0.000001;
  const coincide=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=tolerancia;
  const conciliado=this.tipoCierre==="CONCILIADO_FISICO";
  const desconocidos=(this.detalles||[]).filter(f=>f.origenStockInicial==="APERTURA_DESCONOCIDA");
  if(this.fechaInicio?.getTime()!==inicio.getTime()||this.fechaFin?.getTime()!==fin.getTime()||this.fechaBaseStock?.getTime()!==inicio.getTime()){
    throw new Error("El período y la fecha base del stock no coinciden.");
  }
  if(this.origenBase==="CIERRE_ANTERIOR"&&!this.cierreAnteriorId){
    throw new Error("Debe indicar el cierre anterior que respalda la apertura.");
  }
  if(["APERTURA_CONFIRMADA","APERTURA_RECONSTRUIDA","APERTURA_PARCIAL_DESCONOCIDA"].includes(this.origenBase)&&(!this.observacionBase||this.cierreAnteriorId)){
    throw new Error("La apertura inicial requiere una explicación y no puede señalar otro cierre.");
  }
  if(["APERTURA_RECONSTRUIDA","APERTURA_PARCIAL_DESCONOCIDA"].includes(this.origenBase)&&!conciliado){
    throw new Error("La apertura reconstruida o desconocida requiere un cierre conciliado.");
  }
  if(desconocidos.length&&!conciliado){
    throw new Error("Un cierre ordinario no admite aperturas desconocidas.");
  }
  if(this.origenBase==="APERTURA_PARCIAL_DESCONOCIDA"&&!desconocidos.length){
    throw new Error("No existen productos con apertura desconocida.");
  }
  if(desconocidos.length&&!["APERTURA_PARCIAL_DESCONOCIDA","CIERRE_ANTERIOR"].includes(this.origenBase)){
    throw new Error("Debe identificar las aperturas desconocidas en el origen del cierre.");
  }
  if(conciliado){
    if(this.sede!=="TIENDITA"||this.anio!==2026||this.mes!==11){
      throw new Error("Esta conciliación especial corresponde únicamente a noviembre de 2026 de TIENDITA.");
    }
    if(this.fechaInventarioFisico?.getTime()!==fin.getTime()){
      throw new Error("La fecha del inventario físico debe corresponder al primer día del siguiente mes.");
    }
    if(!this.observacionBase){
      throw new Error("Debe registrar la explicación de la conciliación física.");
    }
  }else if(this.fechaInventarioFisico){
    throw new Error("Un cierre ordinario no admite una fecha de conciliación física.");
  }
  const idsFisicos=new Set();
  for(const fila of this.detalles||[]){
    const desconocida=fila.origenStockInicial==="APERTURA_DESCONOCIDA";
    if(conciliado){
      if(!Number.isFinite(fila.stockFisico)||fila.stockFisico<0){
        throw new Error(`Falta confirmar el inventario físico del producto ${fila.codigo}.`);
      }
      if(!fila.inventarioIds?.length){
        throw new Error(`Falta el respaldo físico del producto ${fila.codigo}.`);
      }
      for(const id of fila.inventarioIds){
        if(idsFisicos.has(String(id))){
          throw new Error("Existen respaldos físicos repetidos.");
        }
        idsFisicos.add(String(id));
      }
      if(!fila.origenStockInicial){
        throw new Error(`Falta identificar el origen del saldo inicial del producto ${fila.codigo}.`);
      }
      if(!coincide(fila.stockFisico,fila.stockFinal)){
        throw new Error(`El saldo final del producto ${fila.codigo} no coincide con el inventario físico.`);
      }
      if(desconocida){
        if(![750,353,505,46,405,637,919].includes(fila.codigo)){
          throw new Error(`El producto ${fila.codigo} no está autorizado para esta conciliación excepcional.`);
        }
        if(fila.stockInicial!==null||fila.stockTeorico!==null||fila.diferenciaInventario!==null){
          throw new Error(`El producto ${fila.codigo} tiene una apertura desconocida y no admite cantidades históricas inventadas.`);
        }
        if(!fila.observacionConciliacion){
          throw new Error(`Falta explicar la apertura desconocida del producto ${fila.codigo}.`);
        }
        const reconstruido=fila.stockFisico-fila.entradas+fila.salidas+fila.ventasContado;
        if(!Number.isFinite(reconstruido)||reconstruido>=-tolerancia){
          throw new Error(`El producto ${fila.codigo} no cumple la condición de conciliación excepcional.`);
        }
        continue;
      }
    }
    if(!Number.isFinite(fila.stockInicial)||fila.stockInicial<0){
      throw new Error(`Falta una apertura válida para el producto ${fila.codigo}.`);
    }
    const calculado=fila.stockInicial+fila.entradas-fila.salidas-fila.ventasContado;
    if(!Number.isFinite(calculado)){
      throw new Error(`Existencia calculada inválida para el producto ${fila.codigo}.`);
    }
    if(conciliado){
      if(!coincide(calculado,fila.stockTeorico)){
        throw new Error(`El saldo teórico del producto ${fila.codigo} no coincide con sus movimientos.`);
      }
      if(!coincide(fila.stockFisico-fila.stockTeorico,fila.diferenciaInventario)){
        throw new Error(`La diferencia de inventario del producto ${fila.codigo} es incorrecta.`);
      }
      if(!coincide(fila.stockTeorico+fila.diferenciaInventario,fila.stockFinal)){
        throw new Error(`El saldo final conciliado del producto ${fila.codigo} es incorrecto.`);
      }
      if(fila.origenStockInicial==="RECONSTRUIDO_DESDE_FISICO"&&!coincide(fila.diferenciaInventario,0)){
        throw new Error(`La apertura reconstruida del producto ${fila.codigo} no coincide con el conteo físico.`);
      }
    }else{
      if(!coincide(calculado,fila.stockFinal)){
        throw new Error(`El saldo final del producto ${fila.codigo} no coincide con sus movimientos.`);
      }
      if(fila.stockFisico!==null||fila.diferenciaInventario!==null||fila.inventarioIds?.length||fila.origenStockInicial==="RECONSTRUIDO_DESDE_FISICO"){
        throw new Error(`El producto ${fila.codigo} contiene datos de conciliación en un cierre ordinario.`);
      }
      if(fila.stockTeorico!==null&&!coincide(calculado,fila.stockTeorico)){
        throw new Error(`El saldo teórico del producto ${fila.codigo} es incorrecto.`);
      }
    }
  }
});
export default mongoose.model("CierreInventario",cierreSchema);
