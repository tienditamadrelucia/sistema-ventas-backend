import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import { randomUUID } from "node:crypto";
import { fallo } from "./controlCaja.js";

// =============================================
// CONFIGURACIÓN CLOUDINARY
// =============================================

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_NAME,
  api_key: process.env.CLOUDINARY_KEY,
  api_secret: process.env.CLOUDINARY_SECRET
});

// =============================================
// FORMATOS PERMITIDOS
// =============================================

const FORMATOS = new Set([
  "image/jpeg",
  "image/png",
  "image/webp"
]);

const CARPETAS = {
  REFERENCIA: "pedidos/referencias",
  DESPACHO: "pedidos/despachos",
  RECEPCION: "pedidos/recepciones"
};

// =============================================
// RECEPCIÓN TEMPORAL DE FOTOGRAFÍAS
// =============================================

const upload = multer({

  storage: multer.memoryStorage(),

  limits: {
    fileSize: 8 * 1024 * 1024,
    files: 6
  },

  fileFilter: (req, file, callback) => {

    if (!FORMATOS.has(file.mimetype)) {

      return callback(
        fallo(
          400,
          "Solo se permiten imágenes JPG, PNG o WEBP."
        )
      );

    }

    callback(null, true);

  }

});

// =============================================
// MIDDLEWARE PARA RECIBIR FOTOGRAFÍAS
// =============================================

export function recibirFotografiasPedido(
  req,
  res,
  next
) {

  upload.array("fotografias", 6)(
    req,
    res,
    error => {

      if (!error) {
        return next();
      }

      let mensaje = error.message;

      if (error.code === "LIMIT_FILE_SIZE") {
        mensaje =
          "Cada fotografía debe pesar menos de 8 MB.";
      }

      if (
        error.code === "LIMIT_FILE_COUNT" ||
        error.code === "LIMIT_UNEXPECTED_FILE"
      ) {
        mensaje =
          "Puede adjuntar hasta 6 fotografías por operación.";
      }

      return res.status(400).json({
        ok: false,
        mensaje
      });

    }
  );

}

// =============================================
// SUBIR UNA FOTOGRAFÍA
// =============================================

function subirFotografia(
  archivo,
  carpeta
) {

  return new Promise((resolve, reject) => {

    const stream = cloudinary.uploader.upload_stream({

      folder: carpeta,

      public_id: randomUUID(),

      resource_type: "image",

      type: "authenticated",

      allowed_formats: [
        "jpg",
        "jpeg",
        "png",
        "webp"
      ],

      overwrite: false,

      transformation: [
        {
          width: 1600,
          height: 1600,
          crop: "limit"
        },
        {
          quality: "auto:good",
          fetch_format: "jpg"
        }
      ]

    }, (error, resultado) => {

      if (error || !resultado) {

        return reject(
          fallo(
            502,
            "No se pudo almacenar la fotografía."
          )
        );

      }

      resolve(resultado);

    });

    stream.on("error", reject);

    stream.end(archivo.buffer);

  });

}

// =============================================
// SUBIR VARIAS FOTOGRAFÍAS
// =============================================

export async function guardarFotografiasPedido(
  archivos,
  tipo,
  responsable
) {

  const carpeta = CARPETAS[tipo];

  if (!carpeta) {
    throw fallo(
      400,
      "Tipo de fotografía inválido."
    );
  }

  const fotografias = [];

  try {

    for (const archivo of archivos || []) {

      const resultado = await subirFotografia(
        archivo,
        carpeta
      );

      fotografias.push({

        archivo: resultado.public_id,

        nombreOriginal: archivo.originalname,

        descripcion: "",

        fecha: new Date(),

        responsable

      });

    }

    return fotografias;

  } catch (error) {

    await eliminarFotografiasPedido(
      fotografias
    );

    throw error;

  }

}

// =============================================
// GENERAR URL TEMPORAL DE CONSULTA
// =============================================

export function urlFotografiaPedido(
  publicId
) {

  return cloudinary.url(publicId, {

    secure: true,

    resource_type: "image",

    type: "authenticated",

    sign_url: true,

    format: "jpg",

    transformation: [
      {
        width: 1600,
        crop: "limit"
      }
    ]

  });

}

// =============================================
// ELIMINAR FOTOGRAFÍAS
// =============================================

export async function eliminarFotografiasPedido(
  fotografias
) {

  const resultados = [];

  for (const fotografia of fotografias || []) {

    if (!fotografia.archivo) continue;

    try {

      await cloudinary.uploader.destroy(
        fotografia.archivo,
        {
          resource_type: "image",
          type: "authenticated",
          invalidate: true
        }
      );

    } catch (error) {

      resultados.push({
        archivo: fotografia.archivo,
        error: error.message
      });

      console.error(
        "No se pudo eliminar fotografía de pedido:",
        fotografia.archivo
      );

    }

  }

  return resultados;

}