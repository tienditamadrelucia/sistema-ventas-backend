import mongoose from "mongoose";

const { Schema } = mongoose;

// =============================================
// RESPONSABLE
// =============================================

const ResponsableSchema = new Schema({

  usuarioId: {
    type: Schema.Types.ObjectId,
    ref: "Usuario",
    required: true
  },

  usuario: {
    type: String,
    required: true
  },

  nombre: {
    type: String,
    required: true
  }

}, { _id: false });

// =============================================
// FOTOGRAFÍAS DEL ENVÍO Y RECEPCIÓN
// =============================================

const FotografiaSchema = new Schema({

  archivo: {
    type: String,
    required: true
  },

  nombreOriginal: {
    type: String,
    default: ""
  },

  descripcion: {
    type: String,
    default: ""
  },

  fecha: {
    type: Date,
    default: Date.now
  },

  responsable: {
    type: ResponsableSchema,
    required: true
  }

});

// =============================================
// ARTÍCULOS DEL ENVÍO
// =============================================

const ArticuloEnvioSchema = new Schema({

  articuloPedidoId: {
    type: Schema.Types.ObjectId,
    required: true
  },

  productoId: {
    type: Schema.Types.ObjectId,
    ref: "Producto",
    required: true
  },

  codigo: {
    type: Number,
    required: true
  },

  descripcion: {
    type: String,
    required: true
  },

  medida: {
    type: String,
    default: ""
  },

  cantidadEnviada: {
    type: Number,
    required: true,
    min: 0.000001
  },

  cantidadRecibida: {
    type: Number,
    default: 0,
    min: 0
  },

  observacionesEnvio: {
    type: String,
    default: ""
  },

  observacionesRecepcion: {
    type: String,
    default: ""
  }

});

// =============================================
// MODELO PRINCIPAL DEL ENVÍO
// =============================================

const EnvioPedidoSchema = new Schema({
  envioUnificadoId:{type:mongoose.Schema.Types.ObjectId,ref:"EnvioUnificado",default:undefined},

  pedidoId: {
    type: Schema.Types.ObjectId,
    ref: "Pedido",
    required: true
  },

  numeroPedido: {
    type: Number,
    required: true
  },

  numeroEnvio: {
    type: Number,
    required: true,
    min: 1,
    validate: Number.isInteger
  },

  // -----------------------------------------
  // SEDES
  // -----------------------------------------

  sedeOrigen: {
    type: String,
    enum: ["MONASTERIO"],
    default: "MONASTERIO"
  },

  sedeDestino: {
    type: String,
    enum: ["TIENDITA"],
    default: "TIENDITA"
  },

  // -----------------------------------------
  // TIPO DE ENVÍO
  // -----------------------------------------

  tipoEnvio: {
    type: String,
    enum: ["PARCIAL", "COMPLETO"],
    required: true
  },

  // -----------------------------------------
  // ARTÍCULOS
  // -----------------------------------------

  articulos: {
    type: [ArticuloEnvioSchema],
    required: true,

    validate: {
      validator: articulos =>
        articulos.length > 0 &&
        new Set(
          articulos.map(a =>
            String(a.articuloPedidoId)
          )
        ).size === articulos.length,

      message:
        "El envío debe contener artículos sin duplicados."
    }
  },

  // -----------------------------------------
  // DESPACHO DESDE EL MONASTERIO
  // -----------------------------------------

  fechaEnvio: {
    type: Date,
    default: Date.now,
    required: true
  },

  responsableEnvio: {
    type: ResponsableSchema,
    required: true
  },

  fotografiasEnvio: {
    type: [FotografiaSchema],
    required: true,

    validate: {
      validator: fotografias =>
        fotografias.length > 0,

      message:
        "Debe adjuntar al menos una fotografía del envío."
    }
  },

  observacionesEnvio: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // RECEPCIÓN EN LA TIENDITA
  // -----------------------------------------

  fechaRecepcion: {
    type: Date,
    default: null
  },

  responsableRecepcion: {
    type: ResponsableSchema,
    default: null
  },

  fotografiasRecepcion: {
    type: [FotografiaSchema],
    default: []
  },

  observacionesRecepcion: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // ESTADO DEL ENVÍO
  // -----------------------------------------

  estado: {
    type: String,
    enum: [
      "ENVIADO",
      "RECIBIDO",
      "RECIBIDO_CON_NOVEDADES",
      "CANCELADO"
    ],
    default: "ENVIADO"
  },

  // -----------------------------------------
  // NOVEDADES
  // -----------------------------------------

  tieneNovedades: {
    type: Boolean,
    default: false
  },

  novedades: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // CANCELACIÓN
  // -----------------------------------------

  fechaCancelacion: {
    type: Date,
    default: null
  },

  responsableCancelacion: {
    type: ResponsableSchema,
    default: null
  },

  motivoCancelacion: {
    type: String,
    default: ""
  }

}, {
  timestamps: true,
  optimisticConcurrency: true
});

// =============================================
// VALIDACIÓN DE CANTIDADES
// =============================================

EnvioPedidoSchema.pre("validate", function () {

  for (const articulo of this.articulos || []) {

    if (
      !Number.isFinite(articulo.cantidadEnviada) ||
      articulo.cantidadEnviada <= 0
    ) {
      this.invalidate(
        "articulos",
        "La cantidad enviada debe ser positiva."
      );
    }

    if (
      !Number.isFinite(articulo.cantidadRecibida) ||
      articulo.cantidadRecibida < 0 ||
      articulo.cantidadRecibida >
        articulo.cantidadEnviada
    ) {
      this.invalidate(
        "articulos",
        "La cantidad recibida no puede superar " +
        "la cantidad enviada."
      );
    }

  }

});

// =============================================
// ÍNDICES
// =============================================

EnvioPedidoSchema.index(
  {
    pedidoId: 1,
    numeroEnvio: 1
  },
  {
    unique: true
  }
);

EnvioPedidoSchema.index({
  estado: 1,
  fechaEnvio: 1
});

EnvioPedidoSchema.index({
  numeroPedido: 1
});

EnvioPedidoSchema.index({
  sedeDestino: 1,
  estado: 1
});

export default mongoose.model(
  "EnvioPedido",
  EnvioPedidoSchema
);