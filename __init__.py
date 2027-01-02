# Hermes takes a whole repository as one plugin, and only then updates it by itself.
from .hermes import register

__all__ = ["register"]
