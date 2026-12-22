# Geo queries on location fields

A Location field holds a point, `{ lat, lng }` in degrees (a list field holds several). The Content API reads it as `Location { latitude longitude distance(from:) }`, Hygraph's shape, and **filterable** location fields can also be filtered by distance or area and sorted by distance, which Hygraph can't do.

## Distance

`distance(from: LocationInput!)` is the great-circle distance in meters from `from` to the point:

```graphql
query Near($from: LocationInput!) {
  stores {
    name
    location {
      latitude
      longitude
      distance(from: $from)
    }
  }
}
```

It works on every location field, filterable or not, and inside components.

## Filters and ordering

Mark the field **Filterable** (Schema → field → Settings). It then offers:

| Key                                                            | Matches                                                                     |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `field_distance_lt: { from: { latitude, longitude }, meters }` | a point less than `meters` from `from`                                      |
| `field_within: { north, south, east, west }`                   | a point inside the box. `west` greater than `east` crosses the antimeridian |
| `orderBy: field_distance_ASC` / `_DESC`                        | nearest (or farthest) first. Entries without a point come last              |

For a list field, a filter matches when any point does, and the order uses the nearest point. The order measures from the `distanceFrom` argument, or else from the `from` of the field's `_distance_lt` filter:

```graphql
{
  nearby: stores(
    where: {
      location_distance_lt: {
        from: { latitude: 52.52, longitude: 13.405 }
        meters: 5000
      }
    }
    orderBy: location_distance_ASC
  ) {
    name
  }
  inBerlin: stores(
    where: {
      location_within: { north: 52.68, south: 52.33, east: 13.77, west: 13.08 }
    }
  ) {
    name
  }
  nearestFirst: stores(
    orderBy: location_distance_ASC
    distanceFrom: { latitude: 48.14, longitude: 11.58 }
    first: 10
  ) {
    name
  }
}
```

Over REST, `where` takes the same keys as JSON, and `distanceFrom=<latitude>,<longitude>` the point to order from:

```bash
curl -G "$CONVEX_SITE_URL/rest/v1/stores" \
  -H "Authorization: Bearer $ZELTO_TOKEN" \
  --data-urlencode 'where={"location_distance_lt":{
    "from":{"latitude":52.52,"longitude":13.405},"meters":5000}}' \
  --data-urlencode 'orderBy=location_distance_ASC'
```

Fields of components can be filtered by distance and area too (inside a component filter), but not used to order.

## How it stays fast

The points of filterable location fields are kept in a geospatial index (the Convex Geospatial component, S2 cells over Convex indexes), one entry per point of each document (every stage and locale). A distance or area filter asks it for candidates, like an equality filter on a filterable field does with the field index, so it narrows any number of entries; every candidate is then checked against the whole filter. The index is updated in the same transaction as the content: every save, publish, unpublish and delete. Turning **Filterable** on fills it for the existing entries in the background; turning it off empties it.

Like other index filters, one that matches more than 1,000 entries fails with `QUERY_TOO_BROAD`: narrow the radius or the box, or add another filter.
