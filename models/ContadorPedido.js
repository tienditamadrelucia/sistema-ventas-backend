import mongoose from "mongoose";

const ContadorPedidoSchema = new mongoose.Schema({

  _id: {
    type: String,
    required: true
  },

  secuencia: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    validate: Number.isSafeInteger
  }

}, {
  timestamps: true,
  versionKey: false
});

export default mongoose.model(
  "ContadorPedido",
  ContadorPedidoSchema
);