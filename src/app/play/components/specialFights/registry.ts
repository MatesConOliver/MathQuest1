import { SpecialFightDefinition } from "./types";
import Loc2VietaScales from "./Loc2VietaScales";

export const SPECIAL_FIGHTS: Record<string, SpecialFightDefinition> = {
  loc2_vieta_scales: {
    id: "loc2_vieta_scales",
    name: "The Twin Altars",
    locationOrder: 2,
    locationName: "Location 2: Polynomial Ridge",
    topicTitle: "Topic 2 · Sum and Product of Polynomial Roots",
    description:
      "Dodge projectiles and place the sum and product of the roots on the two altars. Solve three rounds to break the barrier.",
    difficulty: "Normal",
    component: Loc2VietaScales,
  },
};

export const SPECIAL_FIGHTS_LIST: SpecialFightDefinition[] = Object.values(SPECIAL_FIGHTS);

export function getSpecialFightById(id?: string | null): SpecialFightDefinition | null {
  if (!id) return null;
  return SPECIAL_FIGHTS[id] || null;
}
