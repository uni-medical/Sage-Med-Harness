"""Additive scientific-control-plane components for CogEEGAgent v2."""

from .contracts import ROI, ScientificContract, TimeWindow
from .control_plane import ScientificControlPlane
from .supervisor import BoundedLLMSupervisor

__all__ = [
    "BoundedLLMSupervisor",
    "ROI",
    "ScientificContract",
    "ScientificControlPlane",
    "TimeWindow",
]
