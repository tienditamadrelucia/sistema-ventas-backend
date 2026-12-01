import mongoose from "mongoose";

const MonedaSchema = new mongoose.Schema({
  fecha: { type: Date, required: true },
  sede: {
    type: String,
    enum: ["TIENDITA", "MONASTERIO"],
    default: "TIENDITA"
  },
  operacion: { type: String, required: true },
  factura: { type: Number, required: true },
  total: { type: Number, required: true },

  // PAGOS EN PESOS
  efectivoP: { type: Number, default: 0 },
  transferenciaP: { type: Number, default: 0 },
  referenciaP: { type: String, default: "" },
  bancoP: { type: String, default: "" },

  // PAGOS EN BOLÍVARES
  efectivoBs: { type: Number, default: 0 },
  transferenciaBs: { type: Number, default: 0 },
  referenciaTBs: { type: String, default: "" },
  bancoTBs: { type: String, default: "" },
  puntoBs: { type: Number, default: 0 },
  refPunto: { type: String, default: "" },
  lotePunto: { type: String, default: "" },
  pagomovilBs: { type: Number, default: 0 },
  referenciaPMBs: { type: String, default: "" },
  bancoPMBs: { type: String, default: "" },

  // PAGOS EN DÓLARES
  efectivoD: { type: Number, default: 0 },
  zelle: { type: Number, default: 0 },
  referenciaZ: { type: String, default: "" },
  bancoZ: { type: String, default: "" },

  // PAGOS EN BINANCE (USDT)
  binanceUSDT: { type: Number, default: 0, min: 0 },
  referenciaBinance: { type: String, default: "", trim: true },
  tasaUSDT: { type: Number, default: 1, min: 0.00000001 }

}, { timestamps: true });

// IMPEDIR REFERENCIAS DUPLICADAS DE BINANCE
MonedaSchema.index(
  { referenciaBinance: 1 },
  {
    unique: true,
    name: "referencia_binance_unica",
    partialFilterExpression: {
      binanceUSDT: { $gt: 0 },
      referenciaBinance: { $gt: "" }
    }
  }
);

export default mongoose.model("Moneda", MonedaSchema);