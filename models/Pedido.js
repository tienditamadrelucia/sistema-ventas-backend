import mongoose from "mongoose";

const { Schema } = mongoose;

// =============================================
// RESPONSABLE DE LA OPERACIÓN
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
// FOTOGRAFÍAS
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
// ARTÍCULOS DEL PEDIDO
// =============================================

const ArticuloPedidoSchema = new Schema({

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

  categoria: {
    type: String,
    enum: [
      "ORNAMENTOS",
      "MANUALIDADES",
      "GRANJA",
      "COMIDAS"
    ],
    required: true
  },

  tipoFormulario: {
    type: String,
    enum: [
      "GENERAL",
      "ORNAMENTO",
      "MANTEL",
      "COMBO",
      "EMPLATADO",
      "PONCHE"
    ],
    default: "GENERAL"
  },

  cantidad: {
    type: Number,
    required: true,
    min: 0.000001
  },

  // -----------------------------------------
  // CONTROL DE CANTIDADES
  // -----------------------------------------

  cantidadPreparada: {
    type: Number,
    default: 0,
    min: 0
  },

  cantidadEnviada: {
    type: Number,
    default: 0,
    min: 0
  },

  cantidadRecibida: {
    type: Number,
    default: 0,
    min: 0
  },

  cantidadEntregada: {
    type: Number,
    default: 0,
    min: 0
  },

  // -----------------------------------------
  // ORNAMENTOS
  // -----------------------------------------

  color: {
    type: String,
    default: ""
  },

  talla: {
    type: String,
    default: ""
  },

  medidasEspeciales: {
    type: String,
    default: ""
  },

  medidasAltar: {
    ancho: {
      type: Number,
      default: null,
      min: 0
    },

    largo: {
      type: Number,
      default: null,
      min: 0
    },

    caida: {
      type: Number,
      default: null,
      min: 0
    },

    unidad: {
      type: String,
      default: "cm"
    }
  },

  bordado: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // COMIDAS
  // -----------------------------------------

  tipoCarne: {
    type: String,
    enum: [
      "",
      "PERNIL",
      "GALLINA"
    ],
    default: ""
  },

  presentacion: {
    type: String,
    enum: [
      "",
      "EMPLATADO",
      "EMPACADO"
    ],
    default: ""
  },

  sabor: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // OBSERVACIONES Y FOTOGRAFÍAS
  // -----------------------------------------

  observaciones: {
    type: String,
    default: ""
  },

  fotografias: {
    type: [FotografiaSchema],
    default: []
  }

});

// =============================================
// HISTORIAL DEL PEDIDO
// =============================================

const HistorialPedidoSchema = new Schema({

  accion: {
    type: String,
    required: true
  },

  fecha: {
    type: Date,
    default: Date.now
  },

  sede: {
    type: String,
    enum: ["TIENDITA", "MONASTERIO"],
    required: true
  },

  responsable: {
    type: ResponsableSchema,
    required: true
  },

  estadoAnterior: {
    type: String,
    default: ""
  },

  estadoNuevo: {
    type: String,
    default: ""
  },

  observaciones: {
    type: String,
    default: ""
  },

  cambios: {
    type: Schema.Types.Mixed,
    default: null
  }

});

// =============================================
// MODELO PRINCIPAL DEL PEDIDO
// =============================================

const PedidoSchema = new Schema({

  numero: {
    type: Number,
    required: true,
    unique: true
  },

  sedeOrigen: {
    type: String,
    enum: ["TIENDITA"],
    default: "TIENDITA"
  },

  sedePreparacion: {
    type: String,
    enum: ["MONASTERIO"],
    default: "MONASTERIO"
  },

  // -----------------------------------------
  // DATOS DEL CLIENTE
  // -----------------------------------------

  clienteId: {
    type: Schema.Types.ObjectId,
    ref: "Cliente",
    default: null
  },

  cliente: {
    type: String,
    required: true,
    trim: true
  },

  telefono: {
    type: String,
    default: "",
    trim: true
  },

  // -----------------------------------------
  // FECHAS Y HORAS
  // -----------------------------------------

  fechaPedido: {
    type: Date,
    default: Date.now
  },

  fechaEntrega: {
    type: Date,
    required: true
  },

  fechaLimiteDespacho: {
    type: Date,
    default: null
  },

  fechaEnvioMonasterio: {
    type: Date,
    default: null
  },

  fechaRecepcionMonasterio: {
    type: Date,
    default: null
  },

  fechaInicioElaboracion: {
    type: Date,
    default: null
  },

  fechaPreparacionCompleta: {
    type: Date,
    default: null
  },

  fechaUltimoEnvioTiendita: {
    type: Date,
    default: null
  },

  fechaUltimaRecepcionTiendita: {
    type: Date,
    default: null
  },

  fechaEntregaCompleta: {
    type: Date,
    default: null
  },

  fechaCancelacion: {
    type: Date,
    default: null
  },

  // -----------------------------------------
  // RESPONSABLES
  // -----------------------------------------

  responsableRegistro: {
    type: ResponsableSchema,
    required: true
  },

  responsableEnvioMonasterio: {
    type: ResponsableSchema,
    default: null
  },

  responsableRecepcionMonasterio: {
    type: ResponsableSchema,
    default: null
  },

  // -----------------------------------------
  // ESTADO DEL PEDIDO
  // -----------------------------------------

  estado: {
    type: String,
    enum: [
      "SIN_ENVIAR",
      "ENVIADO_MONASTERIO",
      "RECIBIDO_MONASTERIO",
      "EN_ELABORACION",
      "LISTO",
      "ENVIADO_PARCIALMENTE",
      "ENVIADO_COMPLETAMENTE",
      "RECIBIDO_PARCIALMENTE",
      "RECIBIDO_COMPLETAMENTE",
      "ENTREGADO_PARCIALMENTE",
      "ENTREGADO",
      "CANCELADO"
    ],
    default: "SIN_ENVIAR"
  },

  // -----------------------------------------
  // ARTÍCULOS
  // -----------------------------------------

  articulos: {
    type: [ArticuloPedidoSchema],
    required: true,

    validate: {
      validator: articulos =>
        articulos.length > 0,

      message:
        "El pedido debe contener al menos un artículo."
    }
  },

  // -----------------------------------------
  // OBSERVACIONES Y FOTOGRAFÍAS GENERALES
  // -----------------------------------------

  observaciones: {
    type: String,
    default: ""
  },

  fotografias: {
    type: [FotografiaSchema],
    default: []
  },

  // -----------------------------------------
  // CONTROL DE MODIFICACIONES
  // -----------------------------------------

  revision: {
    type: Number,
    default: 1
  },

  revisionConfirmadaMonasterio: {
    type: Number,
    default: 0
  },

  modificacionPendiente: {
    type: Boolean,
    default: false
  },

  motivoCancelacion: {
    type: String,
    default: ""
  },

  // -----------------------------------------
  // HISTORIAL
  // -----------------------------------------

  historial: {
    type: [HistorialPedidoSchema],
    default: []
  }

}, {
  timestamps: true,
  optimisticConcurrency: true
});

// =============================================
// ÍNDICES PARA CONSULTAS Y RECORDATORIOS
// =============================================

PedidoSchema.index({
  estado: 1,
  fechaEntrega: 1
});

PedidoSchema.index({
  "articulos.categoria": 1,
  fechaEntrega: 1
});

PedidoSchema.index({
  modificacionPendiente: 1
});

PedidoSchema.index({
  cliente: 1
});

PedidoSchema.index({
  estado: 1,
  fechaLimiteDespacho: 1
});

export default mongoose.model(
  "Pedido",
  PedidoSchema
);