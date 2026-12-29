import { v2 as cloudinary } from 'cloudinary';

let configured = false;

export function isCloudinaryReady() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
}

function ensureConfigured() {
  if (!isCloudinaryReady()) {
    throw new Error(
      'CLOUDINARY_CLOUD_NAME is missing in server/.env. Copy your exact Cloud Name from the Cloudinary Dashboard header.'
    );
  }
  if (!configured) {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    configured = true;
  }
}

export async function uploadImageToCloudinary(dataUrl, { folder = 'products', publicId } = {}) {
  ensureConfigured();
  const rootFolder = process.env.CLOUDINARY_FOLDER || 'hangify';
  const result = await cloudinary.uploader.upload(dataUrl, {
    folder: `${rootFolder}/${folder}`,
    public_id: publicId,
    resource_type: 'image',
    overwrite: true,
    transformation: [{ quality: 'auto', fetch_format: 'auto' }],
  });
  return {
    url: result.secure_url,
    publicId: result.public_id,
    width: result.width,
    height: result.height,
    format: result.format,
    bytes: result.bytes,
  };
}
