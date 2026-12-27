Pydantic is a Python library that validates data and makes sure it follows the structure and data types you define.

In our project, we're using Pydantic Settings to automatically read, validate, and manage environment variables from .env.
from pydantic_settings import BaseSettings
BaseSettings automatically reads configuration from environment variables and .env files.