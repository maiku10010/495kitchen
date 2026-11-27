SELECT pg_advisory_xact_lock(495, 1);

ALTER TABLE kitchen.items
  ADD COLUMN is_ingredient integer NOT NULL DEFAULT 1 CHECK (is_ingredient IN (0, 1));

-- Retain the old menu catalog for historical references and exclude it from stock operations.
WITH menu(name, category, unit) AS (VALUES
  ('Americano', 'Coffee', 'cup'),
  ('Espresso Tonic', 'Coffee', 'cup'),
  ('Orange Espresso', 'Coffee', 'cup'),
  ('Orange Sunset', 'Coffee', 'cup'),
  ('Café Latte', 'Milk-Based Coffee', 'cup'),
  ('Spanish Latte', 'Milk-Based Coffee', 'cup'),
  ('White Mocha', 'Milk-Based Coffee', 'cup'),
  ('Caramel Macchiato', 'Milk-Based Coffee', 'cup'),
  ('Biscoff Latte', 'Milk-Based Coffee', 'cup'),
  ('Hojicha', 'Matcha', 'cup'),
  ('Matcha Sunrise', 'Matcha', 'cup'),
  ('Strawberry Matcha', 'Matcha', 'cup'),
  ('Matcha Latte', 'Matcha', 'cup'),
  ('Dirty Matcha', 'Matcha', 'cup'),
  ('Soft Pink Milk', 'Refreshers', 'cup'),
  ('Peach Milk', 'Refreshers', 'cup'),
  ('Green Apple Soda', 'Refreshers', 'cup'),
  ('Blueberry Soda', 'Refreshers', 'cup'),
  ('Strawberry Soda', 'Refreshers', 'cup'),
  ('Chicken Kebab', 'Solo', 'serving'),
  ('Chicken Kebab Jumbowl', 'Solo', 'serving'),
  ('Chicken Shawarma Rice', 'Solo', 'serving'),
  ('Garlic Cheese Omelette', 'Solo', 'serving'),
  ('Mushroom and Cheese Omelette', 'Solo', 'serving'),
  ('Chicken Wrap', 'Solo', 'serving'),
  ('Cheesy Mushroom Chicken Burger', 'Solo', 'serving'),
  ('Chicken Quesadilla', 'Sharing', 'serving'),
  ('Garlic Cheese Quesadilla', 'Sharing', 'serving'),
  ('Garlic Mushroom & Cheese Quesadilla', 'Sharing', 'serving'),
  ('Cilantro Fries', 'Sharing', 'serving'),
  ('Dynamite Rolls', 'Sharing', 'serving'),
  ('Fries Taco', 'Sharing', 'serving'),
  ('French Fries', 'Sharing', 'serving'),
  ('Flavored Fries', 'Sharing', 'serving'),
  ('Chicken Nuggets with Fries/Rice', 'Sharing', 'serving'),
  ('Chicken Tenders with Fries/Rice', 'Sharing', 'serving'),
  ('Extra Cheese', 'Extras', 'serving'),
  ('Garlic Sauce', 'Extras', 'serving'),
  ('Mushroom', 'Extras', 'serving'),
  ('Onion', 'Extras', 'serving'),
  ('Plain Rice', 'Extras', 'serving'),
  ('Rice Pilaf', 'Extras', 'serving'),
  ('Flour Tortilla', 'Extras', 'serving'),
  ('Asian Sauce', 'Extra Sauce', 'serving'),
  ('Cheese Sauce', 'Extra Sauce', 'serving'),
  ('Honey Mustard', 'Extra Sauce', 'serving'),
  ('BBQ Sauce', 'Extra Sauce', 'serving')
)
UPDATE kitchen.items AS item
SET is_ingredient = 0
FROM menu
WHERE LOWER(item.name) = LOWER(menu.name)
  AND item.category = menu.category
  AND item.unit = menu.unit;

-- Starter raw materials. Stock movements and actual supplier costs are entered by each branch.
WITH catalog(name, category, unit) AS (VALUES
  ('Coffee Beans', 'Beverage Bases', 'kg'),
  ('Matcha Powder', 'Beverage Bases', 'g'),
  ('Hojicha Powder', 'Beverage Bases', 'g'),
  ('Tonic Water', 'Beverage Bases', 'L'),
  ('Soda Water', 'Beverage Bases', 'L'),
  ('Orange Juice', 'Beverage Bases', 'L'),
  ('Fresh Milk', 'Dairy & Alternatives', 'L'),
  ('Condensed Milk', 'Dairy & Alternatives', 'kg'),
  ('Cheese', 'Dairy & Alternatives', 'kg'),
  ('Eggs', 'Dairy & Alternatives', 'pc'),
  ('White Chocolate Sauce', 'Flavorings', 'L'),
  ('Caramel Sauce', 'Flavorings', 'L'),
  ('Biscoff Spread', 'Flavorings', 'kg'),
  ('Biscoff Biscuits', 'Flavorings', 'kg'),
  ('Strawberry Syrup', 'Flavorings', 'L'),
  ('Peach Syrup', 'Flavorings', 'L'),
  ('Green Apple Syrup', 'Flavorings', 'L'),
  ('Blueberry Syrup', 'Flavorings', 'L'),
  ('Chicken Thigh Fillets', 'Protein', 'kg'),
  ('Chicken Breast Fillets', 'Protein', 'kg'),
  ('Chicken Tenders (Raw)', 'Protein', 'kg'),
  ('Chicken Nuggets (Frozen)', 'Protein', 'kg'),
  ('Garlic', 'Produce', 'kg'),
  ('Onion', 'Produce', 'kg'),
  ('Mushrooms', 'Produce', 'kg'),
  ('Tomatoes', 'Produce', 'kg'),
  ('Cucumber', 'Produce', 'kg'),
  ('Lettuce', 'Produce', 'kg'),
  ('Cilantro', 'Produce', 'g'),
  ('Lemon', 'Produce', 'kg'),
  ('Strawberries', 'Produce', 'kg'),
  ('Chili Peppers', 'Produce', 'g'),
  ('Uncooked Rice', 'Grains & Bakery', 'kg'),
  ('Flour Tortillas', 'Grains & Bakery', 'pc'),
  ('Burger Buns', 'Grains & Bakery', 'pc'),
  ('Frozen French Fries', 'Grains & Bakery', 'kg'),
  ('Spring Roll Wrappers', 'Grains & Bakery', 'pc'),
  ('All-Purpose Flour', 'Grains & Bakery', 'kg'),
  ('Breadcrumbs', 'Grains & Bakery', 'kg'),
  ('Cooking Oil', 'Sauces & Seasonings', 'L'),
  ('Butter', 'Sauces & Seasonings', 'kg'),
  ('Mayonnaise', 'Sauces & Seasonings', 'kg'),
  ('Garlic Sauce (Prep)', 'Sauces & Seasonings', 'L'),
  ('Asian Sauce (Prep)', 'Sauces & Seasonings', 'L'),
  ('Cheese Sauce (Prep)', 'Sauces & Seasonings', 'L'),
  ('Honey Mustard', 'Sauces & Seasonings', 'L'),
  ('BBQ Sauce', 'Sauces & Seasonings', 'L'),
  ('Soy Sauce', 'Sauces & Seasonings', 'L'),
  ('Salt', 'Sauces & Seasonings', 'g'),
  ('Black Pepper', 'Sauces & Seasonings', 'g'),
  ('Sugar', 'Sauces & Seasonings', 'kg'),
  ('Ground Cumin', 'Sauces & Seasonings', 'g'),
  ('Paprika', 'Sauces & Seasonings', 'g'),
  ('Chili Powder', 'Sauces & Seasonings', 'g'),
  ('Chicken Stock', 'Sauces & Seasonings', 'L')
), added AS (
  INSERT INTO kitchen.items (name, category, unit, minimum, cost, branch_id)
  SELECT catalog.name, catalog.category, catalog.unit, 0, NULL, branch.id
  FROM catalog CROSS JOIN kitchen.branches AS branch
  WHERE branch.active = 1 AND NOT EXISTS (
    SELECT 1 FROM kitchen.items AS existing
    WHERE existing.branch_id = branch.id
      AND existing.is_ingredient = 1
      AND LOWER(TRIM(existing.name)) = LOWER(catalog.name)
  )
  RETURNING branch_id
)
INSERT INTO kitchen.activity (id, title, detail, time, branch_id)
SELECT gen_random_uuid()::text, 'Ingredient catalog added', COUNT(*) || ' ingredients added',
       TO_CHAR(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), branch_id
FROM added
GROUP BY branch_id;
