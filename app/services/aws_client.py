"""Build AWS Bedrock clients from .env settings (no terminal exports needed)."""
import boto3
from app.config import settings

def bedrock_runtime_client():
    kwargs = {"region_name": settings.aws_region} 
    #kwargs is a Python dictionary containing keyword arguments.
    if settings.aws_access_key_id and settings.aws_secret_access_key:
        kwargs["aws_access_key_id"] = settings.aws_access_key_id
        kwargs["aws_secret_access_key"] = settings.aws_secret_access_key
        # If both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are set in the .env file, 
        # they are added to the kwargs dictionary.
        #  This allows the boto3 client to authenticate using these credentials.
        if settings.aws_session_token:
            kwargs["aws_session_token"] = settings.aws_session_token
    elif settings.aws_access_key_id or settings.aws_secret_access_key:
        raise ValueError("Set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in .env")
    
# This is the most important line.
# boto3.client() creates an AWS service client.
# "bedrock-runtime" specifies the Bedrock Runtime service.
# **kwargs passes the region and available credentials.
#     The resulting client can send requests to Bedrock.    
    return boto3.client("bedrock-runtime", **kwargs)
#   Fron here goto llm.py and
#  call this function to get the client and then use it to send requests to Bedrock.