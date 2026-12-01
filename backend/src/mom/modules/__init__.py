"""Manufacturing domain modules (bounded contexts, docs/02 §2.4).

Each module: domain/ (pure), application/ (commands, handlers, views),
infrastructure/ (tables, mapping, repositories), api/ (HTTP), events.py
(public event names), contracts.py (read-only facade for other modules).
"""
