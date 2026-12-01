"""Quantity value object: an exact decimal amount bound to a unit of measure.

Floats are never used for quantities. Arithmetic across different units is an
error; conversions are explicit (UoM conversion service arrives with the
configuration module).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal


@dataclass(frozen=True, slots=True)
class Quantity:
    value: Decimal
    uom: str

    def __post_init__(self) -> None:
        if not isinstance(self.value, Decimal):
            object.__setattr__(self, "value", Decimal(str(self.value)))
        if not self.uom:
            raise ValueError("Quantity requires a unit of measure")
        if not self.value.is_finite():
            raise ValueError("Quantity must be finite")

    @classmethod
    def of(cls, value: int | str | Decimal, uom: str) -> Quantity:
        return cls(Decimal(str(value)), uom)

    def _check(self, other: Quantity) -> None:
        if other.uom != self.uom:
            raise ValueError(f"unit mismatch: {self.uom} vs {other.uom}")

    def __add__(self, other: Quantity) -> Quantity:
        self._check(other)
        return Quantity(self.value + other.value, self.uom)

    def __sub__(self, other: Quantity) -> Quantity:
        self._check(other)
        return Quantity(self.value - other.value, self.uom)

    def __mul__(self, factor: int | Decimal) -> Quantity:
        return Quantity(self.value * Decimal(factor), self.uom)

    def __neg__(self) -> Quantity:
        return Quantity(-self.value, self.uom)

    def __lt__(self, other: Quantity) -> bool:
        self._check(other)
        return self.value < other.value

    def __le__(self, other: Quantity) -> bool:
        self._check(other)
        return self.value <= other.value

    @property
    def is_negative(self) -> bool:
        return self.value < 0

    @property
    def is_zero(self) -> bool:
        return self.value == 0

    def __str__(self) -> str:
        return f"{self.value.normalize():f} {self.uom}"
