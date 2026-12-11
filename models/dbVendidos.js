import mongoose from "mongoose";
const asignacionSchema = new mongoose.Schema({
  grupoId: {type: mongoose.Schema.Types.ObjectId,ref: "GrupoGallinas",default: null},
  unidades: {type: Number,min: 1,required: true,validate: Number.isSafeInteger}
},{_id: false});
const VendidoSchema = new mongoose.Schema({
  factura: {type: Number,required: true},
  productoId: {type: mongoose.Schema.Types.ObjectId,ref: "Producto",required: true},
  descuentaInventario: {type: Boolean,default: true},
  cantidad: {type: Number,required: true},
  precio: {type: Number,required: true},
  dscto: {type: Number,default: 0},
  total: {type: Number,required: true},
  sede: {type: String,enum: ["TIENDITA","MONASTERIO"],default: "TIENDITA",required: true},
  origenProducto: {type: String,enum: ["COMPRADO","PRODUCCION_MONASTERIO"],default: undefined},
  costoUnitarioUSD: {type: Number,min: 0,default: undefined},
  actividadProductiva: {type: mongoose.Schema.Types.ObjectId,ref: "ActividadProductiva",default: null},
  generaParticipacion: {type: Boolean,default: false},
  beneficiarioParticipacion: {type: String,enum: ["TIENDITA","MONASTERIO","NINGUNO"],default: "NINGUNO"},
  tipoParticipacion: {type: String,enum: ["NINGUNA","PORCENTAJE","MONTO_FIJO"],default: "NINGUNA"},
  valorParticipacion: {type: Number,default: 0},
  montoParticipacion: {type: Number,default: 0},
  // CONTROL DE HUEVOS
  huevosUnidades: {type: Number,min: 1,default: undefined,validate: Number.isSafeInteger},
  fechaVentaHuevos: {type: Date,default: undefined},
  asignacionesHuevos: {type: [asignacionSchema],default: undefined},
  // CONTROL DE LOTES DE POLLOS
  loteId: {type: mongoose.Schema.Types.ObjectId,ref: "LoteCrianza",default: null},
  presentacionProduccion: {type: String,enum: ["PIEZA","PAQUETE_DOS","SOLO_PESO"],default: undefined},
  cantidadPresentaciones: {type: Number,min: 1,default: null,validate: {
    validator: valor => valor == null || Number.isSafeInteger(valor),
    message: "La cantidad de piezas o paquetes debe ser un número entero."
  }}
},{timestamps: true});
// VALIDAR CONTROL DE HUEVOS
VendidoSchema.pre("validate",function(){
  const tieneControlHuevos =
    this.huevosUnidades !== undefined ||
    this.fechaVentaHuevos ||
    this.asignacionesHuevos?.length;
  if(!tieneControlHuevos) return;
  const asignaciones = this.asignacionesHuevos || [];
  const grupos = asignaciones.map(item => String(item.grupoId || "SIN_GRUPO"));
  const totalAsignado = asignaciones.reduce((suma,item) => suma + item.unidades,0);
  if(
    !this.fechaVentaHuevos ||
    !Number.isSafeInteger(this.huevosUnidades) ||
    this.huevosUnidades < 1 ||
    !Number.isSafeInteger(this.cantidad * 2) ||
    Math.abs(this.cantidad * 30 - this.huevosUnidades) > 0.00001 ||
    !asignaciones.length ||
    totalAsignado !== this.huevosUnidades ||
    new Set(grupos).size !== grupos.length
  ){
    throw new Error("Las presentaciones de huevos no coinciden con la cantidad ni con los grupos asignados.");
  }
});
// VALIDAR CONTROL DE LOTES DE POLLOS
VendidoSchema.pre("validate",function(){
  const tieneControlLote =
    this.loteId != null ||
    this.presentacionProduccion != null ||
    this.cantidadPresentaciones != null;
  if(!tieneControlLote) return;
  if(!this.loteId){
    throw new Error("Debe identificar el lote de producción del pollo vendido.");
  }
  if(!["PIEZA","PAQUETE_DOS","SOLO_PESO"].includes(this.presentacionProduccion)){
    throw new Error("Debe indicar una presentación válida del pollo vendido.");
  }
  if(
    this.huevosUnidades != null ||
    this.fechaVentaHuevos ||
    this.asignacionesHuevos?.length
  ){
    throw new Error("Una venta no puede tener simultáneamente control de huevos y de pollos.");
  }
  const gramos = Math.round(this.cantidad * 1000);
  if(
    !Number.isFinite(this.cantidad) ||
    !Number.isSafeInteger(gramos) ||
    gramos <= 0 ||
    Math.abs(this.cantidad * 1000 - gramos) >= 0.000001
  ){
    throw new Error("El peso del pollo vendido debe ser mayor que cero y tener hasta tres decimales.");
  }
  if(this.presentacionProduccion === "SOLO_PESO"){
    if(this.cantidadPresentaciones != null){
      throw new Error("Este producto se controla únicamente por kilos.");
    }
  }else{
    if(
      !Number.isSafeInteger(this.cantidadPresentaciones) ||
      this.cantidadPresentaciones <= 0
    ){
      throw new Error("Debe indicar la cantidad de piezas o paquetes vendidos.");
    }
  }
});
// ÍNDICE PARA CONTROL DE HUEVOS
VendidoSchema.index({
  "asignacionesHuevos.grupoId": 1,
  fechaVentaHuevos: 1,
  sede: 1
});
// ÍNDICE PARA CONTROL DE POLLOS
VendidoSchema.index({
  loteId: 1,
  sede: 1,
  productoId: 1
});
export default mongoose.model("vendidos",VendidoSchema);