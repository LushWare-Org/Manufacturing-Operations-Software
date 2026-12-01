"""Public event types published by this module (the module's async contract).

Other modules and external consumers may depend on these names and on the
payload fields documented in contracts/events/*.json (schema registry).
"""

ITEM_CREATED = "mom.product_definition.item.created.v1"
ITEM_UPDATED = "mom.product_definition.item.updated.v1"
ITEM_STATUS_CHANGED = "mom.product_definition.item.status_changed.v1"

ALL = (ITEM_CREATED, ITEM_UPDATED, ITEM_STATUS_CHANGED)
