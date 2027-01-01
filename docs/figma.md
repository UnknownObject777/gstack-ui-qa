# Import a Figma reference

After `qa-driver.mjs start`, use the same `QA_DATA_DIR` and the printed run ID.
Only `hybrid` and `vision_only` runs can import an image. Choose one command.

```sh
node scripts/figma-fetch.mjs --run "$RUN" --figma-png frame.png
node scripts/figma-fetch.mjs --run "$RUN" --figma-png frame.png --figma-spec frame.json
node scripts/figma-fetch.mjs --run "$RUN" --figma-url 'https://www.figma.com/design/FILE_KEY/Example?node-id=12-34'
```

Local imports work offline. For REST, supply `FIGMA_TOKEN` through the process
environment. The helper requests the selected node and its 2x PNG export.
Only API requests carry the token. If Figma returns HTTP 429, retry later.

Success creates `runs/<run_id>/figma/{design-spec.json,reference.png}` under
the data directory and prints a JSON summary. An existing reference is never
replaced. The driver, report and telemetry are unchanged. Keep both files private
and out of version control.

## Local and MCP contract

For a host with Figma MCP, export the selected frame to a PNG, map its metadata
to the JSON below and use the second command. Do not include tokens, signed URLs
or the full API response. For a PNG alone, the helper uses pixel dimensions as
the viewport and an empty node list. Supply JSON for scaled exports.

```json
{
  "viewport": { "width": 390, "height": 844 },
  "nodes": [
    {
      "id": "12:35",
      "name": "Heading",
      "type": "TEXT",
      "selector": "main h1",
      "box": { "x": 16, "y": 24, "width": 280, "height": 32 },
      "style": { "fontFamily": "Inter", "fontSize": 24, "fontWeight": 600, "lineHeight": 32, "color": "#222222" }
    }
  ]
}
```

- Required: `viewport` with positive numeric width and height in design pixels
  and `nodes`, a flat array. REST includes the frame and its visible descendants
  in preorder. Each node requires a unique nonempty string `id`.
- Optional strings: `name`, `type` (Figma node type) and `selector` (CSS selector
  supplied by the host, never guessed by the REST importer).
- Optional `box` requires numeric `x`, `y`, `width` and `height` in design pixels
  relative to the frame's top left. The PNG export scale does not affect these.
- Optional `style` fields, omitted when unknown:
  - Strings: `fontFamily`, `layoutMode` (Figma layout mode).
  - Number: `fontWeight`. Numbers in design pixels: `fontSize`, `lineHeight`,
    `letterSpacing`, `gap`, `paddingTop`, `paddingRight`, `paddingBottom`, `paddingLeft`.
  - `borderRadius`: one pixel value or four in top-left, top-right, bottom-right,
    bottom-left order.
  - `color`, `backgroundColor`, `borderColor`: #RRGGBB or #RRGGBBAA strings.
    REST uses the first visible paint if solid. It does not composite gradients,
    ancestor opacity or per-character text overrides.
