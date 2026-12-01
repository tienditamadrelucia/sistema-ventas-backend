import ContadorPedido from "../models/ContadorPedido.js";

export async function siguienteNumeroPedido(session) {

  const contador = await ContadorPedido.findOneAndUpdate(

    {
      _id: "PEDIDOS"
    },

    {
      $inc: {
        secuencia: 1
      }
    },

    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: false,
      session: session || undefined
    }

  );

  if (
    !contador ||
    !Number.isSafeInteger(contador.secuencia) ||
    contador.secuencia <= 0
  ) {
    throw new Error(
      "No se pudo generar el número del pedido."
    );
  }

  return contador.secuencia;
}

export function formatoNumeroPedido(numero) {

  return String(numero).padStart(6, "0");

}