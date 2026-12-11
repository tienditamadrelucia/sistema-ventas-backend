import Vendidos from "../models/dbVendidos.js";
import {fallo} from "./controlCaja.js";
import {filtroSedeStock} from "./saldoInventario.js";
export async function protegerVentasPollos({factura,sede,session}){
  if(factura===undefined||factura===null)return;
  const vinculados=await Vendidos.findOne({
    ...filtroSedeStock(sede),
    factura, 
    loteId:{$exists:true,$ne:null}
  }).select("_id").session(session).lean();
  if(vinculados){
    throw fallo(409,"Esta factura contiene ventas de pollo vinculadas a un lote. Su modificación requiere una conciliación administrativa.");
  }
} 