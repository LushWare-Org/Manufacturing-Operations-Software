"""Shared kernel: framework-free building blocks used by every module.

Nothing in here may import FastAPI, SQLAlchemy, Pydantic or any app package
(enforced by import-linter).
"""
