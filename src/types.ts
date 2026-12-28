// Shared shapes: Gram YAML ingredient DB + app extensions, and parsed
// Gram CLI outputs (build / shop / check).

export interface Nutrition {
  calories: number; protein: number; carbs: number; fat: number;
  sugar?: number; fiber?: number; sodium?: number; // kcal, g, mg per 100 g raw
}
export interface Physical { density?: number; yield?: number; unit_weight?: number }
export interface IngredientEntry {
  name: string;
  aliases?: string[];
  category?: string;
  tags?: string[];
  // app extensions (Gram ignores unknown fields):
  origin?: 'local' | 'fr' | 'import';
  season?: { months: number[] }; // 1..12
  role?: 'main';
  physical?: Physical;
  nutrition?: Nutrition;
}
export type IngredientDb = Record<string, IngredientEntry>;

export interface IngredientUsage { id: string; name: string; qty?: number; unit?: string; normalizedMass?: number }
export interface RecipeSummary {
  slug: string; title: string; file: string;
  ingredients: IngredientUsage[];      // from build shopping_list
  nutrition?: { total: Record<string, number>; per100g?: Record<string, number>; coverage?: number };
  warnings: { code: string; message: string }[];
  missingIngredients: string[];
}
export interface ShopItem {
  id: string; name: string; qtyDisplay: string;
  amount?: number; unit?: string; isEstimate: boolean;
  category?: string; recipes: string[];
}
export interface CheckDiagnostic { file: string; code: string; severity: string; message: string }
