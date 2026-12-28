import { ImageSourcePropType } from 'react-native';

import { CatalogProductRecord } from '../app/contracts';
import { COLORS, IoniconName } from './theme';

const LOCAL_PRODUCT_IMAGES: Record<string, ImageSourcePropType> = {
  'lotte-xylitol-lime-mint': require('../../assets/products/lotte-xylitol-lime-mint.jpg'),
  'lotte-xylitol-lime-mint-55g': require('../../assets/products/lotte-xylitol-lime-mint.jpg'),
};

export function resolveProductImage(
  product: CatalogProductRecord | null,
): ImageSourcePropType | null {
  if (!product) {
    return null;
  }
  if (product.image_key && LOCAL_PRODUCT_IMAGES[product.image_key]) {
    return LOCAL_PRODUCT_IMAGES[product.image_key];
  }
  if (LOCAL_PRODUCT_IMAGES[product.id]) {
    return LOCAL_PRODUCT_IMAGES[product.id];
  }
  if (
    typeof product.image_url === 'string' &&
    (product.image_url.startsWith('http://') || product.image_url.startsWith('https://'))
  ) {
    return { uri: product.image_url };
  }
  return null;
}

export interface ProductVisualFallback {
  icon: IoniconName;
  bg: string;
  border: string;
  tint: string;
  categoryLabel: string;
}

export function getProductVisualFallback(
  product: CatalogProductRecord,
): ProductVisualFallback {
  const haystack = `${product.name} ${product.brand} ${product.variant}`.toLowerCase();

  if (haystack.includes('fami') || haystack.includes('sữa') || haystack.includes('uống')) {
    return {
      icon: 'cafe-outline',
      bg: COLORS.infoBg,
      border: COLORS.infoBorder,
      tint: COLORS.info,
      categoryLabel: 'Đồ uống',
    };
  }
  if (haystack.includes('mì') || haystack.includes('hảo hảo')) {
    return {
      icon: 'restaurant-outline',
      bg: COLORS.warningBg,
      border: COLORS.warningBorder,
      tint: COLORS.warning,
      categoryLabel: 'Mì ăn liền',
    };
  }
  if (haystack.includes('nước mắm') || haystack.includes('cholimex')) {
    return {
      icon: 'flask-outline',
      bg: COLORS.dangerBg,
      border: COLORS.dangerBorder,
      tint: COLORS.danger,
      categoryLabel: 'Gia vị',
    };
  }
  if (haystack.includes('yến mạch') || haystack.includes('gạo') || haystack.includes('bánh')) {
    return {
      icon: 'leaf-outline',
      bg: COLORS.primarySoft,
      border: '#BCE3DC',
      tint: COLORS.primary,
      categoryLabel: 'Ngũ cốc',
    };
  }
  return {
    icon: 'nutrition-outline',
    bg: COLORS.mutedSurface,
    border: COLORS.borderStrong,
    tint: COLORS.primaryDark,
    categoryLabel: 'Thực phẩm',
  };
}
